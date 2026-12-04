import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { stockOverview } from '../server/ledger.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';

/**
 * Every growing list pages with ?limit=&offset= (server/paging.ts): default
 * 50, max 200, total of all matching rows, and the derived filters (low
 * stock, still reserved) computed in SQL so pages and total stay right.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false };
const TOKEN = 'machine-token';
let view = '';
let db: Database.Database;
let app: Express;

// 130 products, every third one below its reorder point; 120 movements on
// the first product; 70 purchase orders; 60 reservations, 5 of them fully
// delivered and 1 partly.
beforeAll(async () => {
  db = openDb(':memory:');
  db.prepare("INSERT INTO warehouses (code, name) VALUES ('MUC-1', 'Munich')").run();
  db.prepare("INSERT INTO suppliers (name) VALUES ('Acme')").run();
  const product = db.prepare('INSERT INTO products (sku, name, reorder_point) VALUES (?, ?, ?)');
  const move = db.prepare("INSERT INTO movements (product_id, warehouse_id, type, quantity, created_at) VALUES (?, 1, 'receipt', ?, ?)");
  for (let i = 1; i <= 130; i += 1) {
    const id = Number(product.run(`SKU-${String(i).padStart(4, '0')}`, `Product ${i}`, 10).lastInsertRowid);
    move.run(id, i % 3 === 0 ? 4 : 40, '2026-01-01T00:00:00.000Z');
  }
  move.run(2, 1000, '2026-01-01T00:00:00.000Z'); // enough on hand to deliver beside every reservation
  for (let i = 0; i < 119; i += 1) move.run(1, 1, '2026-02-01T00:00:00.000Z'); // same timestamp: id breaks the tie
  const po = db.prepare("INSERT INTO purchase_orders (po_number, supplier_id, created_at) VALUES (?, 1, '2026-01-01T00:00:00.000Z')");
  for (let i = 1; i <= 70; i += 1) po.run(`PO-${i}`);
  app = createApp({ db, auth, serviceToken: TOKEN });
  view = `${COOKIE_NAME}=${openSessions(db, auth).create('v@example', 'view')}`;
  for (let i = 1; i <= 60; i += 1) {
    await request(app)
      .put('/api/reservations')
      .set('X-Service-Token', TOKEN)
      .send({ source: 'mod-17', reference: `AB-${i}`, warehouse_code: 'MUC-1', actor: 'a@example', lines: [{ sku: 'SKU-0002', quantity: 2 }] })
      .expect(200);
  }
  for (let i = 1; i <= 6; i += 1) {
    await request(app)
      .post('/api/goods-issues')
      .set('X-Service-Token', TOKEN)
      .send({ source: 'mod-17', reference: `LS-${i}`, warehouse_code: 'MUC-1', actor: 'l@example', order_reference: `AB-${i}`, lines: [{ sku: 'SKU-0002', quantity: i === 6 ? 1 : 2 }] })
      .expect(201);
  }
});

const get = (path: string) => request(app).get(path).set('Cookie', view);
const ids = (rows: { id: number }[]) => rows.map((r) => r.id);

async function walk(path: string, key: string, total: number): Promise<number[]> {
  const seen: number[] = [];
  for (let offset = 0; offset < total; offset += 50) {
    const sep = path.includes('?') ? '&' : '?';
    seen.push(...ids((await get(`${path}${sep}offset=${offset}`)).body[key]));
  }
  return seen;
}

describe.each([
  ['/api/stock', 'rows', 130],
  ['/api/products/1/movements', 'movements', 120],
  ['/api/purchase-orders', 'purchase_orders', 70],
  ['/api/reservations', 'reservations', 55],
])('%s pages', (path, key, total) => {
  it('returns 50 by default with the total of all rows', async () => {
    const res = await get(path).expect(200);
    expect(res.body[key]).toHaveLength(50);
    expect(res.body).toMatchObject({ total, limit: 50, offset: 0 });
  });

  it('slices by limit and offset', async () => {
    const all = await walk(path, key, total);
    const res = await get(`${path}?limit=7&offset=20`).expect(200);
    expect(ids(res.body[key])).toEqual(all.slice(20, 27));
    expect(res.body).toMatchObject({ total, limit: 7, offset: 20 });
  });

  it('refuses a limit above 200 or malformed values with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=-5', 'limit=2.5', 'offset=-1', 'offset=x']) {
      expect((await get(`${path}?${q}`)).status, q).toBe(422);
    }
  });

  it('keeps a stable order across pages: every row exactly once', async () => {
    const all = await walk(path, key, total);
    expect(all).toHaveLength(total);
    expect(new Set(all).size).toBe(total);
  });
});

describe('filters run before LIMIT', () => {
  it('low-only counts every product below its reorder point, the same set the summary sees', async () => {
    const res = await get('/api/stock?low=1&limit=5').expect(200);
    const low = stockOverview(db, { lowOnly: true });
    expect(res.body.total).toBe(low.length);
    expect(res.body.rows.every((r: { low: boolean }) => r.low)).toBe(true);
    expect(ids(res.body.rows)).toEqual(ids(low.slice(0, 5)));
  });

  it('search counts every match', async () => {
    const res = await get('/api/stock?search=SKU-00&limit=3').expect(200);
    expect(res.body.total).toBe(99);
    expect(res.body.rows).toHaveLength(3);
  });

  it('reservations leave out what was fully delivered and show what is still open', async () => {
    const res = await get('/api/reservations?limit=2').expect(200);
    expect(res.body.reservations.map((r: { reference: string; open: number }) => [r.reference, r.open])).toEqual([
      ['AB-6', 1],
      ['AB-7', 2],
    ]);
  });

  it('a page of the overview carries the same levels as the full overview', async () => {
    const page = (await get('/api/stock?offset=0&limit=3').expect(200)).body.rows;
    expect(page).toEqual(stockOverview(db).slice(0, 3));
  });
});
