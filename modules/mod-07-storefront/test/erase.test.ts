import type { Express } from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { eraseBuyer } from '../server/erase.js';
import { sendDueMails } from '../server/mails.js';
import { noopPlatform, type CustomerMail } from '../server/platform.js';
import { seed } from '../server/seed.js';

/** Erasing a buyer from the shop (GDPR Art. 17), against what the law keeps. */

const auth = { username: 'admin', password: 'pw', secret: 's', ttlHours: 12, secureCookie: false };
let db: Database.Database;
let app: Express;
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  seed(db);
  app = createApp({ db, auth });
  const res = await request(app).post('/api/admin/login').send({ username: 'admin', password: 'pw' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
});

async function order(email = 'kim@example.test'): Promise<{ id: number; ref: string }> {
  const agent = request.agent(app);
  const { id } = db.prepare("SELECT id FROM products WHERE sku = 'CP-USBC2'").get() as { id: number };
  await agent.post('/api/shop/cart/items').send({ product_id: id, quantity: 1 }).expect(201);
  const { body } = await agent.post('/api/shop/checkout').send({ name: 'Kim Lang', email, address: 'Weg 1\n1010 Wien', buyer: 'business', company: 'Lang e.U.', vat_id: 'ATU12345678' }).expect(201);
  return db.prepare('SELECT id, ref FROM orders WHERE ref = ?').get(body.ref) as { id: number; ref: string };
}
const admin = (path: string, values: object = {}) => request(app).post(`/api/admin/${path}`).set('Cookie', cookie).send(values);
const erase = (values: object) => admin('erasures', values);

describe('erasing a buyer', () => {
  it('is the admin’s, and wants an email address', async () => {
    await request(app).post('/api/admin/erasures').send({ subject: 'kim@example.test' }).expect(401);
    await erase({ subject: 'Kim' }).expect(422);
  });

  it('takes an unpaid order cancelled before it was confirmed at once — nothing was traded', async () => {
    const mine = await order();
    const other = await order('sam@example.test');
    await admin(`orders/${mine.id}/cancel`).expect(200);
    const look = (await erase({ subject: 'KIM@example.test', dry_run: true }).expect(200)).body;
    expect(look).toEqual({ erased: [mine.ref], kept: [] });
    expect(db.prepare('SELECT email FROM orders WHERE id = ?').get(mine.id)).toEqual({ email: 'kim@example.test' });
    await erase({ subject: 'kim@example.test' }).expect(200);
    const row = db.prepare('SELECT customer_name, email, address, company, vat_id FROM orders WHERE id = ?').get(mine.id);
    expect(row).toEqual({ customer_name: '(erased)', email: '(erased)', address: '(erased)', company: '(erased)', vat_id: null });
    expect(db.prepare('SELECT email FROM orders WHERE id = ?').get(other.id)).toEqual({ email: 'sam@example.test' });
    await request(app).get(`/api/admin/orders/${mine.id}`).set('Cookie', cookie).expect(200);
  });

  it('keeps a running order, and one that was paid until the end of its period', async () => {
    const running = await order();
    const paid = await order();
    await admin(`orders/${paid.id}/mark-paid`).expect(200);
    for (const status of ['confirmed', 'shipped', 'delivered']) await admin(`orders/${paid.id}/status`, { status }).expect(200);
    const report = (await erase({ subject: 'kim@example.test' }).expect(200)).body;
    expect(report).toEqual({
      erased: [],
      kept: [
        { ref: running.ref, until: null },
        { ref: paid.ref, until: `${new Date(Date.now() + 3 * 3_600_000).getUTCFullYear() + 10}-12-31` },
      ],
    });
    expect(eraseBuyer(db, 'kim@example.test', { today: '2099-01-01', country: 'AT', dryRun: false }).erased).toEqual([paid.ref]);
  });

  it('takes declarations with it: those on an erased order, and one that named no order once it was dealt with', async () => {
    const mine = await order();
    await admin(`orders/${mine.id}/status`, { status: 'confirmed' }).expect(200);
    await request(app).post('/api/shop/withdrawals').send({ name: 'Kim Lang', email: 'kim@example.test', order_ref: mine.ref, scope: 'my cable' }).expect(201);
    await request(app).post('/api/shop/withdrawals').send({ name: 'Kim Lang', email: 'kim@example.test', order_ref: 'no idea' }).expect(201);
    await admin(`orders/${mine.id}/cancel`).expect(200);
    const waiting = eraseBuyer(db, 'kim@example.test', { today: '2099-01-01', country: 'AT', dryRun: true });
    expect(waiting).toEqual({ erased: [], kept: [{ ref: mine.ref, until: null }, { ref: 'withdrawal 2', until: null }] });
    await admin('withdrawals/1/handled').expect(200);
    await admin('withdrawals/2/handled').expect(200);
    eraseBuyer(db, 'kim@example.test', { today: '2099-01-01', country: 'AT', dryRun: false });
    expect(JSON.stringify(db.prepare('SELECT * FROM withdrawals').all())).not.toMatch(/kim|lang|cable/i);
  });

  it('sends no mail to an address that is gone', async () => {
    const mine = await order();
    await admin(`orders/${mine.id}/cancel`).expect(200);
    await erase({ subject: 'kim@example.test' }).expect(200);
    const mails: CustomerMail[] = [];
    const platform = { ...noopPlatform, sendMail: async (m: CustomerMail) => void mails.push(m) };
    await sendDueMails(db, { platform, publicBaseUrl: 'https://shop.test', orderUrl: (ref: string) => ref });
    expect(mails.filter((m) => JSON.stringify(m).includes(mine.ref))).toEqual([]);
  });
});
