import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { moduleSummary } from '../server/summary.js';

/** Orders in kg, delivered in parts — and those whose rest never comes. */
let db: Database.Database;
let app: Express;
let cookie: string;

const post = (path: string, body: Record<string, unknown> = {}) => request(app).post(path).set('Cookie', cookie).send(body);

async function ordered(quantity: number) {
  const po = (await post('/api/purchase-orders', { supplier_id: 1, lines: [{ product_id: 1, quantity }] }).expect(201)).body;
  await post(`/api/purchase-orders/${po.id}/order`).expect(200);
  return { id: po.id as number, receive: (...parts: number[]) => post(`/api/purchase-orders/${po.id}/receive`, { warehouse_id: 1, lines: parts.map((quantity) => ({ line_id: po.lines[0].id, quantity })) }) };
}

beforeEach(async () => {
  db = openDb(':memory:');
  db.exec(`
    INSERT INTO suppliers (id, name) VALUES (1, 'Mühle');
    INSERT INTO warehouses (id, code, name) VALUES (1, 'W1', 'Lager');
    INSERT INTO products (id, sku, name, unit, reorder_point) VALUES (1, 'MEHL', 'Mehl', 'kg', 0);
  `);
  app = createApp({ db, auth: { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false } });
  cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'pw' }).expect(200)).headers['set-cookie']![0]!.split(';')[0]!;
});

describe('an order received in parts', () => {
  it.each([[0.3, [0.1, 0.2]], [0.8, [0.7, 0.1]], [2.4, [1.1, 1.3]]])('of %s kg is complete once %j arrived', async (total, parts) => {
    const po = await ordered(total);
    expect((await po.receive(parts[0]!).expect(200)).body.status).toBe('partially_received');
    const done = (await po.receive(parts[1]!).expect(200)).body;
    expect(done.status).toBe('received');
    expect(done.lines[0].qty_received).toBe(total);
  });

  it('counts a line named twice with both, and refuses a fourth decimal', async () => {
    const po = await ordered(10);
    expect((await po.receive(6, 6).expect(422)).body.details[0].message).toBe('Cannot receive 12 kg of MEHL — only 10 open');
    expect(db.prepare('SELECT COUNT(*) AS n FROM movements').get()).toEqual({ n: 0 });
    expect((await po.receive(6, 4).expect(200)).body.status).toBe('received');
    await post('/api/purchase-orders', { supplier_id: 1, lines: [{ product_id: 1, quantity: 0.0004 }] }).expect(422);
  });

  it('left open by an old rounding error is complete after the upgrade', () => {
    const work = mkdtempSync(join(tmpdir(), 'po-'));
    try {
      const path = join(work, 'data.db');
      const old = openDb(path);
      old.exec(`
        ALTER TABLE purchase_orders DROP COLUMN closed_at; ALTER TABLE purchase_orders DROP COLUMN closed_by; ALTER TABLE purchase_orders DROP COLUMN close_reason;
        INSERT INTO suppliers (id, name) VALUES (1, 'M');
        INSERT INTO products (id, sku, name, unit, reorder_point) VALUES (1, 'MEHL', 'Mehl', 'kg', 0);
        INSERT INTO purchase_orders (id, po_number, supplier_id, status, created_at) VALUES (1, 'A', 1, 'partially_received', 'x'), (2, 'B', 1, 'partially_received', 'x');
        INSERT INTO purchase_order_lines (po_id, product_id, qty_ordered, qty_received) VALUES (1, 1, 0.8, 0.7999999999999999), (2, 1, 0.8, 0.7);
      `);
      old.close();
      const db2 = openDb(path);
      expect(db2.prepare('SELECT status FROM purchase_orders ORDER BY id').pluck().all()).toEqual(['received', 'partially_received']);
      expect(db2.prepare('SELECT qty_received FROM purchase_order_lines ORDER BY id').pluck().all()).toEqual([0.8, 0.7]);
      db2.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('an order whose rest will not come', () => {
  it('is closed with a reason, stops waiting and takes no more', async () => {
    const po = await ordered(10);
    await po.receive(8).expect(200);
    await post(`/api/purchase-orders/${po.id}/close`, { reason: ' ' }).expect(422);
    const closed = (await post(`/api/purchase-orders/${po.id}/close`, { reason: 'Discontinued' }).expect(200)).body;
    expect(closed).toMatchObject({ status: 'closed', closed_by: 'admin', close_reason: 'Discontinued' });
    expect(closed.lines[0]).toMatchObject({ qty_ordered: 10, qty_received: 8 });
    const tiles = moduleSummary(db).tiles;
    expect(tiles.filter((t) => t.key === 'awaiting_delivery' || t.key === 'open_orders').map((t) => t.value)).toEqual(['0', '0']);
    expect((await request(app).get('/api/purchase-orders').set('Cookie', cookie)).body.purchase_orders[0].status).toBe('closed');
    await po.receive(2).expect(409);
    await post(`/api/purchase-orders/${po.id}/close`, { reason: 'again' }).expect(409);
    await request(app).delete(`/api/purchase-orders/${po.id}`).set('Cookie', cookie).expect(409);
  });

  it('is not a way to end a draft or a complete one', async () => {
    const draft = (await post('/api/purchase-orders', { supplier_id: 1, lines: [{ product_id: 1, quantity: 1 }] })).body.id;
    await post(`/api/purchase-orders/${draft}/close`, { reason: 'x' }).expect(409);
    const po = await ordered(1);
    await po.receive(1);
    await post(`/api/purchase-orders/${po.id}/close`, { reason: 'x' }).expect(409);
  });
});

it('a product somebody reserved is not deleted, and says why', async () => {
  db.exec("INSERT INTO reservations (source, reference, product_id, warehouse_id, quantity, actor, created_at, updated_at, released_at) VALUES ('mod-17', 'AB-1', 1, 1, 1, 'a', 'x', 'x', 'x')");
  const res = await request(app).delete('/api/products/1').set('Cookie', cookie).expect(409);
  expect(res.body.error).toContain('reservations');
});
