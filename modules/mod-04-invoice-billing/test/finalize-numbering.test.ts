import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { noopPlatform } from '../server/platform.js';
import type { AuthConfig } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';

/**
 * A number drawn from PS-10 is gone whether it is used or not. Every refusal
 * of a finalization must therefore happen before the draw, or the legally
 * gapless sequence gets a hole.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's'.repeat(32), ttlHours: 1, secureCookie: false };

const seller: SellerConfig = {
  name: 'Beispiel GmbH',
  addressLines: ['Hauptstraße 1', '80331 München', 'Deutschland'],
  vatId: 'DE123456789',
  iban: 'DE02 1203 0000 0000 2020 51',
  bic: 'BYLADEM1001',
};

let app: Express;
let db: Database.Database;
let cookie: string;
let drawn: number;
/** Holds the draw open while a test sends a second request; null = answer at once. */
let hold: Promise<void> | null;

beforeEach(async () => {
  db = openDb(':memory:');
  drawn = 0;
  hold = null;
  app = createApp({
    db,
    auth,
    seller,
    platform: {
      ...noopPlatform,
      async nextInvoiceNumber() {
        drawn += 1;
        const n = drawn;
        if (hold) await hold;
        return `PS10-${n}`;
      },
    },
  });
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'pw' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
});

const call = (method: 'get' | 'post' | 'put' | 'delete', url: string, body?: object) => {
  const r = request(app)[method](url).set('Cookie', cookie);
  return body ? r.send(body) : r;
};

async function draft(): Promise<number> {
  const c = await call('post', '/api/customers', { name: 'Kunde AG', address: 'Weg 1\n10115 Berlin' });
  expect(c.status).toBe(201);
  const d = await call('post', '/api/invoices', {
    customer_id: c.body.id,
    lines: [{ description: 'Beratung', quantity: 1, unit_price_cents: 10000, vat_rate: 19 }],
  });
  expect(d.status).toBe(201);
  return d.body.id as number;
}

describe('finalizing draws a PS-10 number only when it will be used', () => {
  it('does not draw for an invoice that is already sent', async () => {
    const id = await draft();
    expect((await call('post', `/api/invoices/${id}/finalize`)).status).toBe(200);
    expect(drawn).toBe(1);
    const again = await call('post', `/api/invoices/${id}/finalize`);
    expect(again.status).toBe(409);
    expect(drawn).toBe(1);
  });

  it('does not draw for a draft without lines', async () => {
    const id = await draft();
    db.prepare('DELETE FROM invoice_lines WHERE invoice_id = ?').run(id);
    const refused = await call('post', `/api/invoices/${id}/finalize`);
    expect(refused.status).toBe(422);
    expect(drawn).toBe(0);
  });

  it('does not draw for a draft with an over-precise quantity', async () => {
    const id = await draft();
    db.prepare('UPDATE invoice_lines SET quantity = 1.23456 WHERE invoice_id = ?').run(id);
    const refused = await call('post', `/api/invoices/${id}/finalize`);
    expect(refused.status).toBe(422);
    expect(drawn).toBe(0);
  });

  it('draws once for a double-click, and refuses edits while the number is on its way', async () => {
    const id = await draft();
    let release!: () => void;
    hold = new Promise<void>((r) => (release = r));
    const first = call('post', `/api/invoices/${id}/finalize`).then((r) => r);
    // Let the first request reach the draw before the second arrives.
    while (drawn === 0) await new Promise((r) => setTimeout(r, 5));
    const second = await call('post', `/api/invoices/${id}/finalize`);
    expect(second.status).toBe(409);
    expect((await call('delete', `/api/invoices/${id}`)).status).toBe(409);
    release();
    const done = await first;
    expect(done.status).toBe(200);
    expect(done.body.number).toBe('PS10-1');
    expect(drawn).toBe(1);
  });
});
