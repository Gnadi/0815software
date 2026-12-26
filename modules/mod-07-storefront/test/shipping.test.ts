import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../server/app.js';
import type { AuthConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { orderMail } from '../server/mails.js';
import { seed } from '../server/seed.js';
import { computeTotals, shippingCents } from '../shared/money.js';

/**
 * Shipping costs: one gross amount, shown before the order, frozen with it,
 * and taxed like the goods it goes with.
 */
const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false };
const line = (unit_price_cents: number, vat_rate: number, quantity = 1) => ({ unit_price_cents, vat_rate, quantity });

let db: Database.Database;
let app: Express;
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  seed(db);
  app = createApp({ db, auth, publicBaseUrl: 'https://shop.test' });
  cookie = (await request(app).post('/api/admin/login').send({ username: 'admin', password: 'pw' })).headers['set-cookie']![0]!.split(';')[0]!;
});

const save = (values: object) => request(app).put('/api/admin/settings').set('Cookie', cookie).send(values);
const FORM = { name: 'Kim', email: 'kim@example.test', address: 'Weg 1', buyer: 'business', company: 'Kim GmbH' };

async function cart(quantity = 1) {
  const agent = request.agent(app);
  const product = db.prepare("SELECT id, unit_price_cents FROM products WHERE sku = 'CP-USBC2'").get() as { id: number; unit_price_cents: number };
  const res = await agent.post('/api/shop/cart/items').send({ product_id: product.id, quantity }).expect(201);
  return { agent, cart: res.body, goods: product.unit_price_cents * quantity };
}

describe('the tax on shipping', () => {
  it('is that of the goods', () => {
    expect(computeTotals([line(10_00, 10)], 5_50)).toEqual({
      net_cents: 14_09,
      vat_cents: 1_41,
      gross_cents: 15_50,
      shipping_cents: 5_50,
      by_rate: [{ rate: 10, gross_cents: 15_50, net_cents: 14_09, vat_cents: 1_41 }],
    });
  });

  it('follows the value of the goods at each rate, to the cent', () => {
    const mixed = computeTotals([line(75_00, 19), line(25_00, 7)], 4_90);
    // 3/4 and 1/4 of 4,90 are 3,675 and 1,225: the odd cent goes to one of them.
    expect(mixed.by_rate.map((r) => [r.rate, r.gross_cents])).toEqual([[7, 26_22], [19, 78_68]]);
    expect(mixed.gross_cents).toBe(104_90);
    for (const cents of [1, 2, 3, 99, 4_91]) {
      const t = computeTotals([line(3_33, 19), line(3_33, 7), line(3_34, 0)], cents);
      expect(t.gross_cents).toBe(10_00 + cents);
      expect(t.by_rate.reduce((sum, r) => sum + r.net_cents + r.vat_cents, 0)).toBe(10_00 + cents);
    }
  });

  it('is the higher rate where nothing but free samples goes out', () => {
    expect(computeTotals([line(0, 7), line(0, 19)], 5_00).by_rate).toMatchObject([{ rate: 7, gross_cents: 0 }, { rate: 19, gross_cents: 5_00 }]);
  });
});

describe('shipping costs', () => {
  it('are a flat amount, free from a value of the goods on, and nothing for an empty cart', () => {
    const rate = { shipping_cents: 4_90, free_shipping_from_cents: 50_00 };
    expect([shippingCents(rate, []), shippingCents(rate, [line(49_99, 20)]), shippingCents(rate, [line(25_00, 20, 2)])]).toEqual([0, 4_90, 0]);
    expect(shippingCents({ ...rate, free_shipping_from_cents: null }, [line(99_99, 20)])).toBe(4_90);
  });

  it('are none until the shop sets them', async () => {
    const { cart: c, goods } = await cart();
    expect(c.totals).toMatchObject({ gross_cents: goods, shipping_cents: 0 });
  });

  it('stand in the cart, the order, the export and the mail, and stay what they were', async () => {
    await save({ shipping_cents: 4_90 }).expect(200);
    const { agent, cart: c, goods } = await cart(2);
    expect(c.totals).toMatchObject({ gross_cents: goods + 4_90, shipping_cents: 4_90 });
    const { body } = await agent.post('/api/shop/checkout').send({ ...FORM, expected_gross_cents: goods + 4_90 }).expect(201);
    await save({ shipping_cents: 9_90 }).expect(200);
    const { id } = db.prepare('SELECT id FROM orders WHERE ref = ?').get(body.ref) as { id: number };
    const detail = (await request(app).get(`/api/admin/orders/${id}`).set('Cookie', cookie)).body;
    expect(detail).toMatchObject({ gross_cents: goods + 4_90, shipping_cents: 4_90 });
    expect(detail.vat_breakdown[0].gross_cents).toBe(goods + 4_90);
    const csv = (await request(app).get(`/api/admin/orders/export.csv?search=${body.ref}`).set('Cookie', cookie)).text;
    expect(csv.split('\r\n')[1]).toMatch(/,490,0$/);
    expect(orderMail(db, id, { publicBaseUrl: 'https://shop.test', orderUrl: (ref) => ref }).body).toMatch(/Shipping 4,90 €\nNet /);
  });

  it('raised while somebody was ordering are not charged unseen', async () => {
    const { agent, goods } = await cart();
    await save({ shipping_cents: 4_90 }).expect(200);
    expect((await agent.post('/api/shop/checkout').send({ ...FORM, expected_gross_cents: goods })).status).toBe(409);
  });

  it('are whole cents', async () => {
    for (const wrong of [-1, 4.9, '490', null]) expect((await save({ shipping_cents: wrong })).status, String(wrong)).toBe(422);
    expect((await save({ free_shipping_from_cents: '50' })).status).toBe(422);
    expect((await save({ free_shipping_from_cents: null }).expect(200)).body.settings.free_shipping_from_cents).toBeNull();
  });
});
