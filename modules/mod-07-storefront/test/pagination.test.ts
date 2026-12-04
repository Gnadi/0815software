import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { listOrders } from '../server/store.js';
import type { AuthConfig } from '../server/auth.js';

/**
 * The admin order and product lists page with ?limit=&offset=
 * (server/paging.ts): default 50, max 200, total of every matching row,
 * ties broken by id, and order totals derived from lines bulk-loaded for the
 * page.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
let db: Database.Database;
let app: Express;
let cookie: string;

// 130 products; 120 orders of two lines each, every fourth one paid.
beforeAll(async () => {
  db = openDb(':memory:');
  db.prepare("INSERT INTO categories (name, created_at) VALUES ('All', '2026-01-01')").run();
  const product = db.prepare(
    "INSERT INTO products (sku, name, unit_price_cents, vat_rate, stock, category_id, created_at) VALUES (?, ?, 1000, 20, 5, 1, '2026-01-01')",
  );
  for (let i = 1; i <= 130; i += 1) product.run(`SKU-${String(i).padStart(4, '0')}`, `Product ${i}`);
  const order = db.prepare(
    "INSERT INTO orders (ref, customer_name, email, address, paid_at, paid_by, created_at) VALUES (?, ?, 'c@example.at', 'Wien', ?, ?, '2026-03-01')",
  );
  const line = db.prepare(
    "INSERT INTO order_lines (order_id, position, product_id, sku, name, quantity, unit_price_cents, vat_rate) VALUES (?, ?, ?, 'SKU', 'P', ?, 1000, 20)",
  );
  for (let i = 1; i <= 120; i += 1) {
    const paid = i % 4 === 0;
    const id = Number(order.run(`SO-${String(i).padStart(5, '0')}`, `Buyer ${i}`, paid ? '2026-03-02' : null, paid ? 'admin' : null).lastInsertRowid);
    line.run(id, 1, 1, i);
    line.run(id, 2, 2, 1);
  }
  app = createApp({ db, auth });
  const res = await request(app).post('/api/admin/login').send({ username: 'admin', password: 'test-password' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
});

const get = (path: string) => request(app).get(path).set('Cookie', cookie);
const ids = (rows: { id: number }[]) => rows.map((r) => r.id);
const withQuery = (path: string, query: string) => `${path}${path.includes('?') ? '&' : '?'}${query}`;

describe.each([
  ['/api/admin/orders', 'orders', 120],
  ['/api/admin/products', 'products', 130],
])('%s pages', (path, key, total) => {
  it('returns 50 by default with the total of every row', async () => {
    const res = await get(path).expect(200);
    expect(res.body[key]).toHaveLength(50);
    expect(res.body).toMatchObject({ total, limit: 50, offset: 0 });
  });

  it('slices by limit and offset, in a stable order across pages', async () => {
    const all: number[] = [];
    for (let offset = 0; offset < total; offset += 50) all.push(...ids((await get(withQuery(path, `offset=${offset}`))).body[key]));
    expect(all).toHaveLength(total);
    expect(new Set(all).size).toBe(total);
    const res = await get(withQuery(path, 'limit=6&offset=47')).expect(200);
    expect(ids(res.body[key])).toEqual(all.slice(47, 53));
  });

  it('refuses a limit above 200 or malformed values with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=-1', 'limit=1.5', 'offset=-1', 'offset=x']) {
      expect((await get(withQuery(path, q))).status, q).toBe(422);
    }
  });
});

describe('filters run before LIMIT', () => {
  it('orders count every match of the payment filter', async () => {
    const res = await get('/api/admin/orders?payment=paid&limit=3').expect(200);
    expect(res.body.total).toBe(30);
    expect(res.body.orders.every((o: { payment_status: string }) => o.payment_status === 'paid')).toBe(true);
  });

  it('products count every search match', async () => {
    const res = await get('/api/admin/products?search=SKU-00&limit=2').expect(200);
    expect(res.body.total).toBe(99);
  });

  it('a page carries the same derived totals as the whole list', async () => {
    const res = await get('/api/admin/orders?limit=5&offset=10').expect(200);
    expect(res.body.orders).toEqual(listOrders(db).slice(10, 15));
    expect(res.body.orders[0]).toMatchObject({ ref: 'SO-00110', item_count: 111, gross_cents: 111 * 1000 });
  });
});
