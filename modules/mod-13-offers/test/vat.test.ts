import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { importTransfer } from '../server/transfer-import.js';
import { TRANSFER_VERSION, transferTotals } from '../shared/transfer.js';
import type { AuthConfig } from '../server/auth.js';

/** The rates an offer may carry are the seller's country's — the ones the invoice made from it can. */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };

async function shop(vatId: string) {
  const db = openDb(':memory:');
  const seller = { name: 'S', addressLines: ['A', 'B'], vatId, email: 's@example' };
  const app = createApp({ db, auth, seller });
  const cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' })).headers['set-cookie']![0]!;
  db.prepare("INSERT INTO customers (name, created_at) VALUES ('Kunde', 'x')").run();
  const offer = (vat_rate: number) =>
    request(app)
      .post('/api/offers')
      .set('Cookie', cookie)
      .send({ customer_id: 1, title: 'T', valid_until: '2099-01-01', lines: [{ description: 'Mehl', quantity: 1, unit_price_cents: 500, vat_rate }] });
  return { db, app, cookie, seller, offer };
}

describe('the VAT rates of an offer', () => {
  it('are Austria’s for an Austrian seller, 13 % and 4.9 % included', async () => {
    const { app, cookie, offer } = await shop('ATU12345678');
    expect((await request(app).get('/api/vat-rates').set('Cookie', cookie)).body).toEqual({ rates: [0, 4.9, 10, 13, 20], standard: 20 });
    expect((await offer(13)).status).toBe(201);
    const food = await offer(4.9);
    expect(food.status).toBe(201);
    expect(food.body).toMatchObject({ vat_cents: 25, gross_cents: 525 });
    const german = await offer(19);
    expect(german.status).toBe(422);
    expect(german.body.details[0].field).toBe('lines[0].vat_rate');
  });

  it('are Germany’s for a German one, also after PS-11 replaced the letterhead', async () => {
    const { app, cookie, seller, offer } = await shop('ATU12345678');
    seller.vatId = 'DE123456789';
    expect((await request(app).get('/api/vat-rates').set('Cookie', cookie)).body).toEqual({ rates: [0, 7, 19], standard: 19 });
    expect((await offer(7)).status).toBe(201);
    expect((await offer(20)).status).toBe(422);
  });

  it('need a session to be read', async () => {
    const { app } = await shop('ATU12345678');
    expect((await request(app).get('/api/vat-rates')).status).toBe(401);
  });
});

it('a deal is quoted at the standard rate of the seller, not always at 20 %', async () => {
  const { db } = await shop('DE123456789');
  const lines = [{ description: 'Pilot', quantity: 1, unit_price_cents: 1000, discount_percent: 0, vat_rate: 0, net_cents: 1000 }];
  const transfer = {
    transfer_version: TRANSFER_VERSION,
    origin: { kind: 'deal', module: 'mod-10-crm-lite', reference: 'DEAL-9', url: null },
    currency: 'EUR',
    customer: { party_id: null, name: 'Kunde', contact_person: null, email: null, vat_id: null, address_lines: [] },
    issue_date: '2026-08-01',
    note: null,
    lines,
    totals: transferTotals(lines),
  };
  importTransfer(db, transfer, { actor: 'erika', defaultVatRate: 19 });
  expect(db.prepare('SELECT vat_rate FROM offer_lines').all()).toEqual([{ vat_rate: 19 }]);
});

it('an existing database takes the new rates and keeps its lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mod13-vat-'));
  const file = join(dir, 'old.db');
  try {
    const db = openDb(file);
    db.exec(`INSERT INTO customers (name, created_at) VALUES ('Alt', 'x');
      INSERT INTO offers (customer_id, title, created_at) VALUES (1, 'T', 'x');
      DROP TABLE offer_lines;
      CREATE TABLE offer_lines (id INTEGER PRIMARY KEY AUTOINCREMENT, offer_id INTEGER NOT NULL REFERENCES offers(id) ON DELETE CASCADE, position INTEGER NOT NULL,
        description TEXT NOT NULL, quantity REAL NOT NULL CHECK (quantity > 0), unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
        vat_rate INTEGER NOT NULL CHECK (vat_rate IN (0, 10, 20)),
        discount_percent REAL NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent <= 100));
      CREATE INDEX idx_lines_offer ON offer_lines (offer_id);
      INSERT INTO offer_lines (id, offer_id, position, description, quantity, unit_price_cents, vat_rate, discount_percent) VALUES (7, 1, 1, 'alt', 2, 500, 20, 5);`);
    db.close();
    const upgraded = openDb(file);
    expect(upgraded.prepare('SELECT id, description, vat_rate, discount_percent FROM offer_lines').all()).toEqual([{ id: 7, description: 'alt', vat_rate: 20, discount_percent: 5 }]);
    upgraded.prepare('UPDATE offer_lines SET vat_rate = 4.9').run();
    expect(() => upgraded.prepare('UPDATE offer_lines SET vat_rate = 16').run()).toThrow(/CHECK/);
    upgraded.close();
    const again = new Database(file, { readonly: true });
    expect(again.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_lines_offer'").all()).toHaveLength(1);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
