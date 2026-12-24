import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { eraseCustomer } from '../server/erase.js';
import { todayIso } from '../server/orders.js';
import { noopPlatform, type AuditInfo } from '../server/platform.js';
import { keepUntil } from '../server/retention.js';

/** Erasing a customer from the orders, and how long the law keeps one (server/retention.ts). */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false };
let db: Database.Database;
let app: Express;
let audits: AuditInfo[];
const as = (access: AccessLevel) => `${COOKIE_NAME}=${openSessions(db, auth).create('office@example', access)}`;

beforeEach(() => {
  db = openDb(':memory:');
  audits = [];
  app = createApp({ db, auth, platform: { ...noopPlatform, audit: async (a) => void audits.push(a) } });
});

async function order(email = 'huber@kunde.example', delivered = true) {
  const { body } = await request(app)
    .post('/api/orders')
    .set('Cookie', as('edit'))
    .send({
      customer: { name: 'Kunde e.U.', contact_person: 'Maria Huber', email, vat_id: 'ATU12345678', address: 'Hauptplatz 1' },
      customer_reference: 'Huber-1',
      note: 'ring at Huber',
      lines: [{ description: 'Stuhl', quantity: 1, unit_price_cents: 24900, discount_percent: 0, vat_rate: 20 }],
    })
    .expect(201);
  if (delivered) {
    await request(app).post(`/api/orders/${body.id}/delivery-notes`).set('Cookie', as('edit')).send({ note: 'taken by Huber', lines: [{ order_line_id: body.lines[0].id, quantity: 1 }] }).expect(201);
  }
  return body as { id: number; number: string };
}
const erase = (values: object, access: AccessLevel = 'manage') => request(app).post('/api/erasures').set('Cookie', as(access)).send(values);

describe('how long a record has to stay', () => {
  it('eight years in Germany, seven in Austria, ten where the country is not known, from the end of the year', () => {
    // § 147 Abs. 3 and 4 AO (vouchers: eight years since 2025); § 132 Abs. 1 BAO.
    expect(keepUntil('2026-01-02', 'DE')).toBe('2034-12-31');
    expect(keepUntil('2026-12-31', 'AT')).toBe('2033-12-31');
    expect(keepUntil('2026-05-05', null)).toBe('2036-12-31');
  });

  it('counts New Year’s night as the new year', () => {
    expect(keepUntil('2026-12-31T23:30:00.000Z', 'AT')).toBe('2034-12-31');
    expect(keepUntil('2026-12-31T12:00:00.000Z', 'AT')).toBe('2033-12-31');
  });
});

describe('erasing a customer', () => {
  it('needs manage and somebody to look for', async () => {
    await erase({ subject: 'huber@kunde.example' }, 'edit').expect(403);
    await erase({ subject: ' ' }).expect(422);
  });

  it('keeps what the law keeps, and says until when', async () => {
    const done = await order();
    const open = await order('Huber@Kunde.example', false);
    const { body } = await erase({ subject: 'HUBER@kunde.example' }).expect(200);
    expect(body).toEqual({
      erased: [],
      kept: [
        // The seller's VAT ID is Austrian.
        { ref: done.number, until: `${Number(todayIso().slice(0, 4)) + 7}-12-31` },
        { ref: open.number, until: null },
      ],
    });
    expect(db.prepare('SELECT customer_contact FROM orders WHERE id = ?').get(done.id)).toEqual({ customer_contact: 'Maria Huber' });
  });

  it('afterwards takes the person out and leaves the order', async () => {
    const mine = await order();
    const other = await order('anna@andere.example');
    db.prepare("UPDATE orders SET customer_contact = 'Anna', customer_name = 'Andere GmbH', customer_reference = NULL, note = NULL WHERE id = ?").run(other.id);
    const opts = { today: '2099-01-01', country: 'AT' };
    expect(eraseCustomer(db, 'maria huber', { ...opts, dryRun: true })).toEqual({ erased: [mine.number], kept: [] });
    expect(db.prepare('SELECT customer_contact FROM orders WHERE id = ?').get(mine.id)).toEqual({ customer_contact: 'Maria Huber' });
    expect(eraseCustomer(db, 'maria huber', { ...opts, dryRun: false })).toEqual({ erased: [mine.number], kept: [] });
    const rows = ['orders', 'order_events'].map((t) => db.prepare(`SELECT * FROM ${t} WHERE ${t === 'orders' ? 'id' : 'order_id'} = ?`).all(mine.id));
    expect(JSON.stringify([rows, db.prepare('SELECT note FROM delivery_notes WHERE order_id = ?').all(mine.id)])).not.toMatch(/huber|kunde|ATU1|Hauptplatz/i);
    const after = (await request(app).get(`/api/orders/${mine.id}`).set('Cookie', as('view')).expect(200)).body;
    expect(after).toMatchObject({ number: mine.number, status: 'delivered', customer: { name: '(erased)' } });
    expect(after.lines).toHaveLength(1);
    expect(db.prepare('SELECT customer_name FROM orders WHERE id = ?').get(other.id)).toEqual({ customer_name: 'Andere GmbH' });
  });

  it('is on the trail without the person, and a look is not on it', async () => {
    await order();
    audits = [];
    await erase({ subject: 'huber@kunde.example', dry_run: true }).expect(200);
    expect(audits).toEqual([]);
    await erase({ subject: 'huber@kunde.example' }).expect(200);
    expect(audits).toEqual([{ actor: 'office@example', action: 'customer.erased', resource: 'orders:customer', metadata: { erased: [], kept: 1 } }]);
  });
});
