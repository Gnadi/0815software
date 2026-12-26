/**
 * Invoice numbers from PS-10 over HTTP. The stand-in below keeps PS-10's rules
 * (its own suite pins them): one number per key, the year of the document's
 * date, going on after `used_through`.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import type { AuthConfig } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { addDays, highestNumberOf, todayIso } from '../server/invoices.js';
import { buildPlatform, noopPlatform } from '../server/platform.js';

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's'.repeat(32), ttlHours: 1, secureCookie: false };
const seller: SellerConfig = { name: 'Beispiel GmbH', addressLines: ['Hauptstraße 1', '80331 München', 'Deutschland'], vatId: 'DE123456789', iban: 'DE02 1203 0000 0000 2020 51', bic: 'BYLADEM1001' };

const today = todayIso();
const year = Number(today.slice(0, 4));
let db: Database.Database;
let ps10: Server;
let url: string;
let counters: Map<string, number>;
let byKey: Map<string, string>;
let answer: 'number' | 'lose' | 'refuse';
let cookie: string;

beforeEach(async () => {
  db = openDb(':memory:');
  counters = new Map();
  byKey = new Map();
  answer = 'number';
  ps10 = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const b = JSON.parse(raw) as { date: string; key: string; used_through: number };
      const reply = (status: number, body: object) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (answer === 'refuse') return reply(409, { error: 'INV-2026-0009 was already drawn for this document' });
      let number = byKey.get(b.key);
      if (!number) {
        const y = b.date.slice(0, 4);
        const seq = Math.max(counters.get(y) ?? 0, b.used_through) + 1;
        counters.set(y, seq);
        number = `INV-${y}-${String(seq).padStart(4, '0')}`;
        byKey.set(b.key, number);
      }
      // Drawn, but the caller never hears of it.
      if (answer === 'lose') return req.socket.destroy();
      return reply(201, { scope: 'invoice', value: 1, period_key: '', formatted: number });
    });
  });
  await new Promise<void>((resolve) => ps10.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(ps10.address() as AddressInfo).port}`;
  const res = await request(app(false)).post('/api/login').send({ username: 'admin', password: 'pw' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
});
afterEach(() => new Promise<void>((resolve) => ps10.close(() => resolve())));

const app = (wired = true) => createApp({ db, auth, seller, platform: wired ? { ...noopPlatform, ...buildPlatform({ numberUrl: url, serviceToken: 't' }) } : noopPlatform });

async function draft(): Promise<number> {
  const c = await request(app(false)).post('/api/customers').set('Cookie', cookie).send({ name: 'Kunde AG', address: 'Weg 1\n10115 Berlin' }).expect(201);
  const d = await request(app(false))
    .post('/api/invoices')
    .set('Cookie', cookie)
    .send({ customer_id: c.body.id, lines: [{ description: 'Beratung', quantity: 1, unit_price_cents: 10000, vat_rate: 19 }] })
    .expect(201);
  return d.body.id as number;
}
const issue = async (wired = true, body: object = {}, id?: number) => request(app(wired)).post(`/api/invoices/${id ?? (await draft())}/finalize`).set('Cookie', cookie).send(body);
const n = (seq: number, y = year) => `INV-${y}-${String(seq).padStart(4, '0')}`;

describe('numbers from PS-10', () => {
  it('go on after the local ones when it is wired in, and the local ones after its when it is taken out', async () => {
    expect((await issue(false)).body.number).toBe(n(1));
    expect((await issue(false)).body.number).toBe(n(2));
    expect((await issue()).body.number).toBe(n(3));
    expect((await issue(false)).body.number).toBe(n(4));
    expect((await issue()).body.number).toBe(n(5));
  });

  it('belong to the year of the invoice date', async () => {
    const res = await issue(true, { issue_date: `${year - 1}-12-31`, confirm_backdated: true });
    expect(res.body.number).toBe(n(1, year - 1));
  });

  it('are not lost with an answer: the draft stays, says why, and gets the same number next time', async () => {
    const id = await draft();
    answer = 'lose';
    const failed = await issue(true, {}, id);
    expect(failed.status).toBe(503);
    expect(failed.body.error).toMatch(/PS-10.*still a draft/);
    expect(db.prepare('SELECT status, number FROM invoices WHERE id = ?').get(id)).toEqual({ status: 'draft', number: null });
    answer = 'number';
    expect((await issue(true, {}, id)).body.number).toBe(n(1));
    expect((await issue()).body.number).toBe(n(2));
  });

  it('say so when PS-10 refuses', async () => {
    answer = 'refuse';
    const res = await issue();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/INV-2026-0009 was already drawn/);
  });

  it('are drawn anew when the one that waited has been used locally meanwhile', async () => {
    const id = await draft();
    answer = 'lose';
    await issue(true, {}, id);
    answer = 'number';
    expect((await issue(false)).body.number).toBe(n(1));
    expect((await issue(true, {}, id)).body.number).toBe(n(2));
  });

  it('count only numbers of this module\'s own form as local ones', () => {
    const c = db.prepare("INSERT INTO customers (name, created_at) VALUES ('K', '2026-01-01')").run().lastInsertRowid;
    const add = db.prepare("INSERT INTO invoices (number, customer_id, status, issue_date, due_date, created_at) VALUES (?, ?, 'sent', '2026-01-01', '2026-01-15', '2026-01-01')");
    for (const number of ['INV-2026-0012', 'INV-2026-03-0099', 'RE-2026-0500', 'INV-2025-0700']) add.run(number, c);
    expect(highestNumberOf(db, 2026)).toBe(12);
  });
});

describe('the invoice date', () => {
  it('is never in the future', async () => {
    const res = await issue(false, { issue_date: addDays(today, 1), confirm_backdated: true });
    expect(res.status).toBe(422);
    expect(res.body.details[0].field).toBe('issue_date');
  });

  it('has to be confirmed when it lies before the last invoice, or far back', async () => {
    expect((await issue(false, { issue_date: '1999-01-01' })).status).toBe(409);
    expect((await issue(false, { issue_date: addDays(today, -3) })).status).toBe(200);
    const before = await issue(false, { issue_date: addDays(today, -4) });
    expect(before.status).toBe(409);
    expect(before.body.error).toMatch(/already dated .*confirm_backdated/);
    expect((await issue(false, { issue_date: addDays(today, -3) })).status).toBe(200);
    expect((await issue(false, { issue_date: addDays(today, -4), confirm_backdated: true })).status).toBe(200);
  });
});
