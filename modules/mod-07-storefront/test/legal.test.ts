import type { Express } from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { collectInbox, watchShop } from '../server/inbox-rules.js';
import { orderMail, sendDueMails } from '../server/mails.js';
import type { People, PersonEvent } from '../server/people.js';
import { noopPlatform, type CustomerMail, type PlatformHooks } from '../server/platform.js';
import { seed } from '../server/seed.js';
import { ORDER_BUTTON, WITHDRAW_BUTTON, WITHDRAW_CONFIRM_BUTTON } from '../shared/legal.js';

/**
 * What a shop has to say and to whom: the settings behind its legal pages,
 * who may order, the confirmation mail, and the withdrawal function.
 */

const auth = { username: 'admin', password: 'pw', secret: 's', ttlHours: 12, secureCookie: false };
const SELLER = {
  seller_name: 'Muster Handels GmbH',
  seller_address: 'Gasse 1\n1010 Wien',
  seller_email: 'shop@muster.test',
  seller_phone: '+43 1 000000',
  terms: 'Our terms.',
  privacy: 'https://muster.test/privacy',
  withdrawal: 'You may withdraw within 14 days.',
  shipping_note: 'EUR 5 per parcel, 2–4 working days.',
};
const FORM = { name: 'Kim', email: 'kim@example.test', address: 'Weg 1\n1010 Wien' };

let db: Database.Database;
let app: Express;
let cookie: string;
let mails: CustomerMail[];
let hubDown: boolean;

const platform: PlatformHooks = {
  ...noopPlatform,
  async sendMail(mail) {
    if (hubDown) throw new Error('PS-03 is down');
    mails.push(mail);
  },
};
const ctx = { platform, publicBaseUrl: 'https://shop.test', orderUrl: (ref: string) => `https://shop.test/order/${ref}` };

beforeEach(async () => {
  db = openDb(':memory:');
  seed(db);
  mails = [];
  hubDown = false;
  app = createApp({ db, auth, platform, publicBaseUrl: 'https://shop.test' });
  const res = await request(app).post('/api/admin/login').send({ username: 'admin', password: 'pw' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
});

const save = (values: object) => request(app).put('/api/admin/settings').set('Cookie', cookie).send(values);

async function order(form: object, sku = 'CP-USBC2', quantity = 1) {
  const agent = request.agent(app);
  const { id } = db.prepare('SELECT id FROM products WHERE sku = ?').get(sku) as { id: number };
  await agent.post('/api/shop/cart/items').send({ product_id: id, quantity }).expect(201);
  return agent.post('/api/shop/checkout').send({ ...FORM, ...form });
}
const fields = (res: request.Response) => (res.body.details as { field: string }[]).map((d) => d.field);

describe('the words on the buttons', () => {
  it('are the ones the law names', () => {
    // § 312j Abs. 3 BGB; § 356a Abs. 1 and 3 BGB.
    expect([ORDER_BUTTON, WITHDRAW_BUTTON, WITHDRAW_CONFIRM_BUTTON]).toEqual(['Zahlungspflichtig bestellen', 'Vertrag widerrufen', 'Widerruf bestätigen']);
  });
});

describe('shop settings', () => {
  it('start for businesses with nothing filled in, and say what is missing', async () => {
    expect((await request(app).get('/api/shop/config')).body).toMatchObject({ online_payments: false, mail: true, settings: { audience: 'business', seller_name: '' } });
    const view = (await request(app).get('/api/admin/settings').set('Cookie', cookie)).body;
    expect(view.missing).toEqual(['seller_name', 'seller_address', 'seller_email', 'terms', 'privacy']);
    expect((await request(app).put('/api/admin/settings').send({ audience: 'everyone' })).status).toBe(401);
  });

  it('do not open the shop to consumers while anything they are owed is blank', async () => {
    const res = await save({ audience: 'everyone', ...SELLER, withdrawal: '  ', seller_phone: '' });
    expect(res.status).toBe(422);
    expect(fields(res)).toEqual(['seller_phone', 'withdrawal']);
    expect((await save({ audience: 'everyone', ...SELLER })).body.missing).toEqual([]);
    // Nor can one be blanked afterwards.
    expect((await save({ withdrawal: '' })).status).toBe(422);
  });

  it('keep every version, with who saved it, and an order names the one it was placed under', async () => {
    await save({ terms: 'v1' }).expect(200);
    const first = (await order({ buyer: 'business', company: 'A GmbH' })).body.ref as string;
    await save({ terms: 'v2' }).expect(200);
    expect(db.prepare(`SELECT json_extract(data, '$.terms') AS terms, actor FROM shop_settings ORDER BY id`).all()).toEqual([
      { terms: 'v1', actor: 'admin' },
      { terms: 'v2', actor: 'admin' },
    ]);
    const { id } = db.prepare('SELECT id FROM orders WHERE ref = ?').get(first) as { id: number };
    expect(orderMail(db, id, ctx).body).toContain('Terms\nv1');
  });

  it('refuse what is no email, no audience, or more than one line', async () => {
    expect(fields(await save({ seller_email: 'nope', audience: 'all', seller_name: 'A\nB', terms: 5 }))).toEqual(['audience', 'seller_name', 'terms', 'seller_email']);
  });
});

describe('who may order', () => {
  it('a shop for businesses takes only somebody who orders as a company', async () => {
    expect(fields(await order({}))).toEqual(['buyer']);
    expect(fields(await order({ buyer: 'consumer' }))).toEqual(['buyer']);
    expect(fields(await order({ buyer: 'business' }))).toEqual(['company']);
    expect(fields(await order({ buyer: 'business', company: 'A GmbH', vat_id: '12345' }))).toEqual(['vat_id']);
    const ok = await order({ buyer: 'business', company: 'A GmbH', vat_id: 'atu 123.456-78' });
    expect(ok.status).toBe(201);
    expect(db.prepare('SELECT buyer, company, vat_id FROM orders WHERE ref = ?').get(ok.body.ref)).toEqual({ buyer: 'business', company: 'A GmbH', vat_id: 'ATU12345678' });
  });

  it('a shop for everyone asks, and keeps no company for a person', async () => {
    await save({ audience: 'everyone', ...SELLER }).expect(200);
    expect(fields(await order({}))).toEqual(['buyer']);
    const res = await order({ buyer: 'consumer', company: 'typed before switching' });
    expect(res.body.order).toMatchObject({ buyer: 'consumer', company: null });
  });

  it('refuses the order when the total is not the one the buyer was shown', async () => {
    const stock = () => (db.prepare(`SELECT stock FROM products WHERE sku = 'CP-USBC2'`).get() as { stock: number }).stock;
    const before = stock();
    const res = await order({ buyer: 'business', company: 'A GmbH', expected_gross_cents: 1_490 });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('15,90');
    expect(stock()).toBe(before);
    expect((await order({ buyer: 'business', company: 'A GmbH', expected_gross_cents: 1_590 })).status).toBe(201);
  });
});

describe('the confirmation mail', () => {
  it('carries the order, and for a consumer the right of withdrawal and the way to it', async () => {
    await save({ audience: 'everyone', ...SELLER }).expect(200);
    const { ref } = (await order({ buyer: 'consumer' }, 'CP-USBC2', 2)).body;
    await expect.poll(() => mails).toHaveLength(1);
    const { to, subject, body } = mails[0]!;
    expect([to, subject]).toEqual(['kim@example.test', `We received your order ${ref}`]);
    for (const part of ['2 × USB-C Cable 2 m', '31,80 €', 'VAT 20 % 5,30 €', SELLER.shipping_note, SELLER.withdrawal, 'Our terms.', 'https://shop.test/withdraw', 'Muster Handels GmbH', `https://shop.test/order/${ref}?token=`]) {
      expect(body).toContain(part);
    }
    await order({ buyer: 'business', company: 'A GmbH' });
    await expect.poll(() => mails).toHaveLength(2);
    expect(mails[1]!.body).not.toContain('withdraw');
  });

  it('stays due while PS-03 is away, goes out once, and never for an old order', async () => {
    hubDown = true;
    expect((await order({ buyer: 'business', company: 'A GmbH' })).status).toBe(201);
    expect(await sendDueMails(db, ctx)).toBe(0);
    hubDown = false;
    expect(await sendDueMails(db, ctx)).toBe(1);
    expect(await sendDueMails(db, ctx)).toBe(0);
    expect(mails).toHaveLength(1); // not one for the seeded orders
  });

  it('names a text by its address when it would not fit into a mail', async () => {
    await save({ audience: 'everyone', ...SELLER, terms: 'x'.repeat(60_000) }).expect(200);
    await order({ buyer: 'consumer' });
    await expect.poll(() => mails).toHaveLength(1);
    expect(mails[0]!.body.length).toBeLessThan(20_000);
    expect(mails[0]!.body).toContain('Terms: https://shop.test/legal/terms');
    expect(mails[0]!.body).toContain(SELLER.withdrawal);
  });
});

describe('withdrawing', () => {
  const withdraw = (values: object) => request(app).post('/api/shop/withdrawals').send(values);

  it('takes the declaration, gives a receipt with date and time, and finds the order', async () => {
    await save({ audience: 'everyone', ...SELLER }).expect(200);
    const { ref } = (await order({ buyer: 'consumer' })).body;
    const declared = { name: 'Kim', email: 'KIM@example.test', order_ref: ref.toLowerCase(), scope: 'one cable' };
    const res = await withdraw(declared).expect(201);
    expect(res.body).toEqual({ ...declared, received_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/) });
    await expect.poll(() => mails.length).toBe(2);
    const mail = mails.find((m) => m.subject.includes('withdrawal'))!;
    for (const part of ['Name: Kim', `Order: ${ref.toLowerCase()}`, 'one cable', res.body.received_at.slice(0, 10), res.body.received_at.slice(11, 19)]) expect(mail.body).toContain(part);

    const list = (await request(app).get('/api/admin/withdrawals').set('Cookie', cookie)).body;
    expect(list.withdrawals[0]).toMatchObject({ matched_ref: ref, handled_at: null });
    const detail = (await request(app).get(`/api/admin/orders/${list.withdrawals[0].order_id}`).set('Cookie', cookie)).body;
    expect(detail.withdrawals).toHaveLength(1);
    const handled = await request(app).post(`/api/admin/withdrawals/${list.withdrawals[0].id}/handled`).set('Cookie', cookie).expect(200);
    expect(handled.body.handled_by).toBe('admin');
    await request(app).post(`/api/admin/withdrawals/${list.withdrawals[0].id}/handled`).set('Cookie', cookie).expect(409);
  });

  it('answers the same whether or not the order exists, and still records it', async () => {
    const known = await withdraw({ name: 'A', email: 'miriam.hofer@example.at', order_ref: 'ORD-2026-0001' });
    const unknown = await withdraw({ name: 'A', email: 'a@example.test', order_ref: 'ORD-2026-0001' });
    expect([known.status, Object.keys(known.body)]).toEqual([unknown.status, Object.keys(unknown.body)]);
    expect(db.prepare('SELECT order_id IS NULL AS unmatched FROM withdrawals ORDER BY id').all()).toEqual([{ unmatched: 0 }, { unmatched: 1 }]);
    expect(fields(await withdraw({ name: '', email: 'x', order_ref: 'a\nb' }))).toEqual(['name', 'email', 'order_ref']);
  });

  it('cannot be used to fill a stranger’s inbox', async () => {
    for (let i = 0; i < 5; i += 1) await withdraw({ name: 'X', email: i % 2 ? 'victim@example.test' : 'Victim@example.test', order_ref: 'none' }).expect(201);
    await sendDueMails(db, ctx);
    expect(new Set(mails.map((m) => m.idempotencyKey)).size).toBe(3);
    expect((db.prepare('SELECT COUNT(*) AS n FROM withdrawals').get() as { n: number }).n).toBe(5);
  });

  it('waits for the shop staff, and tells them at once', async () => {
    const events: PersonEvent[] = [];
    const people: People = { enabled: true, notify: (e) => void events.push(e), flush: async () => {} };
    const staff = ['shop@acme.test'];
    watchShop(db, people, staff);
    const before = collectInbox(db, staff[0]!, 'view', staff).count;
    await withdraw({ name: 'A', email: 'a@example.test', order_ref: 'ORD-1' }).expect(201);
    watchShop(db, people, staff);
    expect(events).toEqual([expect.objectContaining({ kind: 'withdrawal', recipients: staff, urgency: 'now' })]);
    expect(collectInbox(db, staff[0]!, 'view', staff).count).toBe(before + 1);
  });
});
