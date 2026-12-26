import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import type { AuthConfig } from '../server/auth.js';
import { cancelOrder, createDeliveryNote, createOrder, listOrders, ordersToDeliver, orderDetail, type OrderInput } from '../server/orders.js';
import { ORDER_STATUSES, type OrderRow } from '../shared/types.js';

/**
 * GET /api/orders is paged (`?limit=&offset=`). The delivery status is
 * derived from the delivery notes, so the status filter derives it in SQL —
 * in thousandths, as `milli` compares — before LIMIT. Pinned here: page
 * sizes, the total under each status, the stable order, and that the SQL
 * status is the detail's, including fractional deliveries that sum to whole.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };

let db: Database.Database;
let app: Express;
let cookie: string;

const order = (name: string, quantities: number[]): OrderInput => ({
  orderDate: '2026-05-04',
  customer: { name, contactPerson: null, email: null, vatId: null, addressLines: [] },
  customerReference: null,
  note: null,
  lines: quantities.map((quantity, i) => ({ description: `Item ${i + 1}`, quantity, unitPriceCents: 1999, discountPercent: 0, vatRate: 20 })),
});

beforeEach(async () => {
  db = openDb(':memory:');
  app = createApp({ db, auth });
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
  for (let i = 0; i < 60; i++) {
    const id = createOrder(db, order(i % 2 === 0 ? `Even ${i} GmbH` : `Odd ${i} KG`, [0.3, 2]), 'mia');
    const [a, b] = orderDetail(db, id).lines.map((l) => l.id);
    const deliver = (lines: { orderLineId: number; quantity: number }[]) =>
      createDeliveryNote(db, id, { deliveredOn: '2026-05-05', note: null, lines }, 'mia', '2026-05-05');
    if (i % 3 === 1) deliver([{ orderLineId: a!, quantity: 0.1 }]);
    if (i % 3 === 2) {
      // 0.1 + 0.2 is 0.30000000000000004 — still exactly the 0.3 ordered.
      deliver([{ orderLineId: a!, quantity: 0.1 }, { orderLineId: b!, quantity: 2 }]);
      deliver([{ orderLineId: a!, quantity: 0.2 }]);
    }
    if (i % 7 === 0 && i % 3 !== 2) cancelOrder(db, id, 'withdrawn', 'mia');
  }
});

const get = (path: string) => request(app).get(path).set('Cookie', cookie);

describe('GET /api/orders paging', () => {
  it('returns 50 by default with the total, and pages in a stable order', async () => {
    const first = await get('/api/orders');
    expect(first.body.orders).toHaveLength(50);
    expect(first.body).toMatchObject({ total: 60, limit: 50, offset: 0 });
    const ids: number[] = [];
    for (let offset = 0; offset < 60; offset += 8) {
      ids.push(...((await get(`/api/orders?limit=8&offset=${offset}`)).body.orders as OrderRow[]).map((o) => o.id));
    }
    expect(ids).toEqual(listOrders(db).map((o) => o.id));
  });

  it('a dashboard gets the orders still to deliver, within its dates', () => {
    db.prepare("UPDATE orders SET order_date = '2026-06-01' WHERE id % 4 = 0").run();
    for (const range of [{}, { from: '2026-05-05' }, { to: '2026-05-04' }, { from: '2027-01-01' }]) {
      const expected = listOrders(db).filter(
        (o) => (o.status === 'open' || o.status === 'partially_delivered') && o.order_date >= (range.from ?? '') && o.order_date <= (range.to ?? '9'),
      );
      expect(ordersToDeliver(db, range), JSON.stringify(range)).toEqual(expected);
    }
    expect(ordersToDeliver(db, {}).length).toBeGreaterThan(20);
  });

  it('filters the derived status before the page, as the detail derives it', async () => {
    const all = listOrders(db).map((o) => orderDetail(db, o.id));
    for (const status of ORDER_STATUSES) {
      const expected = all.filter((o) => o.status === status);
      expect(expected.length, status).toBeGreaterThan(0);
      const page = await get(`/api/orders?status=${status}&limit=3`);
      expect(page.body.total, status).toBe(expected.length);
      expect((page.body.orders as OrderRow[]).map((o) => o.id), status).toEqual(expected.slice(0, 3).map((o) => o.id));
    }
  });

  it('applies the search before the page', async () => {
    const page = await get('/api/orders?search=even&limit=10&offset=25');
    expect(page.body.total).toBe(30);
    expect(page.body.orders).toHaveLength(5);
  });

  it('refuses a limit above 200 and non-integers with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=abc', 'offset=-5']) {
      expect((await get(`/api/orders?${q}`)).status, q).toBe(422);
    }
  });
});
