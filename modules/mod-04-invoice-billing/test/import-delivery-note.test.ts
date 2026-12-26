import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';
import { buildPlatform, noopPlatform } from '../server/platform.js';
import { sendSourceReports } from '../server/source-reports.js';
import { TRANSFER_VERSION, transferLineNet, transferTotals, type DocumentTransfer } from '../shared/transfer.js';

/**
 * Billing a delivery note from MOD-17: one draft per delivery, for exactly
 * what was delivered, idempotent on the delivery note number — and MOD-17
 * told, over HTTP, that it was billed.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false };
const seller: SellerConfig = { name: 'Muster GmbH', addressLines: ['Lassallestraße 5', '1020 Wien'], vatId: 'ATU12345678', iban: 'AT611904300234573201', bic: 'BKAUATWW' };
const TOKEN = 'machine-token';
/** The database of the app under test, where its sessions live. */
let db: ReturnType<typeof openDb>;
const as = (access: AccessLevel) => `${COOKIE_NAME}=${openSessions(db, auth).create(`${access}@example`, access)}`;

/** A delivery note as MOD-17 puts it on the wire: 3 of 4 desks, 10 % off. */
function delivery(reference = 'LS-2026-0001', kind: DocumentTransfer['origin']['kind'] = 'delivery'): DocumentTransfer {
  const base = { description: 'Schreibtisch', quantity: 3, unit_price_cents: 38900, discount_percent: 10, vat_rate: 20 };
  const lines = [{ ...base, net_cents: transferLineNet(base) }];
  return {
    transfer_version: TRANSFER_VERSION,
    origin: { kind, module: 'mod-17-orders-delivery', reference, issued_at: '2026-10-20', accepted_at: '2026-10-18' },
    currency: 'EUR',
    customer: { name: 'Beispiel AG', contact_person: null, email: 'office@beispiel.example', vat_id: null, address_lines: ['Ring 5', '1010 Wien'], party_id: null, source: 'mod-13-offers', external_id: '7' },
    lines,
    totals: transferTotals(lines),
    note: 'Lieferschein LS-2026-0001 vom 2026-10-20 zu Auftrag AB-2026-0003',
  };
}

/** A stand-in MOD-17: serves transfers and records the "invoiced" calls. */
let server: Server;
let ordersUrl: string;
let notes: Record<string, DocumentTransfer>;
/** While set, MOD-17 answers every message with it. */
let refuseMessages: number | null;
let billed: { number: string; token: string | undefined; body: unknown }[];

beforeEach(async () => {
  notes = { 'LS-2026-0001': delivery(), 'AN-2026-0007': { ...delivery('AN-2026-0007', 'offer') } };
  billed = [];
  refuseMessages = null;
  server = createServer((req, res) => {
    const transfer = /^\/api\/delivery-notes\/([^/]+)\/transfer$/.exec(req.url ?? '');
    const invoiced = /^\/api\/delivery-notes\/([^/]+)\/invoiced$/.exec(req.url ?? '') ?? /^\/api\/delivery-notes\/([^/]+)\/(invoice-withdrawn)$/.exec(req.url ?? '');
    if (transfer && req.method === 'GET') {
      const note = notes[decodeURIComponent(transfer[1]!)];
      res.writeHead(note ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(note ?? { error: 'Delivery note not found' }));
      return;
    }
    if (invoiced && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        if (refuseMessages !== null) {
          res.writeHead(refuseMessages).end();
          return;
        }
        billed.push({ number: `${decodeURIComponent(invoiced[1]!)}${invoiced[2] ? ' released' : ''}`, token: req.headers['x-service-token'] as string | undefined, body: JSON.parse(raw) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  ordersUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function appWith(db: Database.Database): Express {
  return createApp({ db, auth, seller, platform: { ...noopPlatform, ...buildPlatform({ ordersUrl, serviceToken: 'own-platform-token', peerToken: TOKEN }) } });
}

/** An app wired to MOD-17 for the notes and to a stand-in MOD-13 for one offer. */
function appWithOffer(): { app: Express; offersTold: unknown[] } {
  const offersTold: unknown[] = [];
  const offer = delivery('AN-2026-0007', 'offer');
  offer.origin.module = 'mod-13-offers';
  for (const n of ['LS-2026-0001', 'LS-2026-0002']) {
    notes[n] = delivery(n);
    notes[n]!.origin.offer = { module: 'mod-13-offers', reference: 'AN-2026-0007' };
  }
  const app = createApp({
    db: (db = openDb(':memory:')),
    auth,
    seller,
    platform: {
      ...noopPlatform,
      ...buildPlatform({ ordersUrl, peerToken: TOKEN }),
      fetchOffer: async () => offer,
      tellOffers: async (info) => void offersTold.push([info.number, info.action, info.invoiceId, info.actor]),
    },
  });
  return { app, offersTold };
}
const post = (app: Express, path: string, body: object = {}) => request(app).post(path).set('Cookie', as('manage')).send(body);
const note = (n: string) => ({ delivery_note_number: n });
const OFFER = { offer_number: 'AN-2026-0007' };

describe('one offer, two ways to bill it', () => {
  it('takes the day of delivery as the day of supply', async () => {
    notes['LS-2026-0009'] = delivery('LS-2026-0009');
    db = openDb(':memory:');
    const app = appWith(db);
    const res = await post(app, '/api/invoices/import-delivery-note', note('LS-2026-0009')).expect(201);
    expect(res.body.delivery_date).toBe('2026-10-20');
  });

  it('refuses the delivery note once the offer is billed, and tells MOD-17 it is covered', async () => {
    const { app, offersTold } = appWithOffer();
    const whole = await post(app, '/api/invoices/import-offer', OFFER).expect(201);
    const refused = await post(app, '/api/invoices/import-delivery-note', note('LS-2026-0001')).expect(409);
    expect(refused.body.error).toMatch(/LS-2026-0001 delivers offer AN-2026-0007, which draft #\d+ already bills/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoices').get()).toEqual({ n: 1 });
    expect(billed.map((b) => [b.number, b.body])).toEqual([['LS-2026-0001', { reference: `mod-04-invoice-billing:draft ${whole.body.id}`, actor: 'manage@example' }]]);

    // The draft goes: the delivery is open again, over there and here.
    await request(app).delete(`/api/invoices/${whole.body.id}`).set('Cookie', as('manage')).expect(200);
    await sendSourceReports(db, noopPlatform);
    expect(billed.map((b) => b.number)).toEqual(['LS-2026-0001', 'LS-2026-0001 released']);
    expect(offersTold).toEqual([
      ['AN-2026-0007', 'billed', whole.body.id, 'manage@example'],
      ['AN-2026-0007', 'released', whole.body.id, 'manage@example'],
    ]);
    await post(app, '/api/invoices/import-delivery-note', note('LS-2026-0001')).expect(201);
  });

  it('refuses the offer once a delivery of it is billed; its other deliveries go on', async () => {
    const { app } = appWithOffer();
    await post(app, '/api/invoices/import-delivery-note', note('LS-2026-0001')).expect(201);
    const refused = await post(app, '/api/invoices/import-offer', OFFER).expect(409);
    expect(refused.body.error).toMatch(/already being billed by delivery: LS-2026-0001 \(draft #\d+\)/);
    await post(app, '/api/invoices/import-delivery-note', note('LS-2026-0002')).expect(201);
  });

  it('bills again after a cancellation, and the new invoice names the one it replaces', async () => {
    const { app } = appWithOffer();
    const first = await post(app, '/api/invoices/import-delivery-note', note('LS-2026-0001')).expect(201);
    const sent = await post(app, `/api/invoices/${first.body.id}/finalize`).expect(200);
    await post(app, `/api/invoices/${first.body.id}/cancel`, { reason: 'Falsche Anschrift' }).expect(200);
    const second = await post(app, '/api/invoices/import-delivery-note', note('LS-2026-0001')).expect(201);
    expect(second.body.id).not.toBe(first.body.id);
    expect(second.body.replaces).toEqual([{ id: first.body.id, number: sent.body.number }]);
    // Still once: asking again finds the invoice that stands.
    expect((await post(app, '/api/invoices/import-delivery-note', note('LS-2026-0001')).expect(200)).body.id).toBe(second.body.id);
    expect(billed.map((b) => [b.number, (b.body as { reference: string }).reference.split(' ')[1]])).toEqual([
      ['LS-2026-0001', String(first.body.id)],
      ['LS-2026-0001 released', String(first.body.id)],
      ['LS-2026-0001', String(second.body.id)],
    ]);
  });

  it('keeps a message MOD-17 did not take, sends it later, and in order', async () => {
    const app = appWith((db = openDb(':memory:')));
    const platform = buildPlatform({ ordersUrl, peerToken: TOKEN });
    refuseMessages = 503;
    const draft = await post(app, '/api/invoices/import-delivery-note', note('LS-2026-0001')).expect(201);
    await request(app).delete(`/api/invoices/${draft.body.id}`).set('Cookie', as('manage')).expect(200);
    await sendSourceReports(db, platform);
    expect(billed).toEqual([]);
    refuseMessages = null;
    await sendSourceReports(db, platform);
    expect(billed.map((b) => b.number)).toEqual(['LS-2026-0001', 'LS-2026-0001 released']);
    await sendSourceReports(db, platform);
    expect(billed).toHaveLength(2);
  });

  it('adopts a database whose origins were unique among cancelled invoices too', () => {
    db = openDb(':memory:');
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_invoices_origin%'").all() as { name: string }[]).map((i) => i.name);
    expect(indexes).toEqual(['idx_invoices_origin_live']);
  });
});

describe('POST /api/invoices/import-delivery-note', () => {
  it('bills exactly what was delivered, once, and tells MOD-17', async () => {
    db = openDb(':memory:');
    const app = appWith(db);
    const first = await request(app).post('/api/invoices/import-delivery-note').set('Cookie', as('edit')).send({ delivery_note_number: 'LS-2026-0001' }).expect(201);
    // Discounted lines are folded to their exact net, as for an offer: 3 × 389.00 − 10 % = 1050.30.
    expect(first.body).toMatchObject({ status: 'draft', imported: true, net_cents: 105030, gross_cents: 126036, customer_name: 'Beispiel AG' });
    expect(first.body.note).toContain('LS-2026-0001');
    expect(billed).toEqual([
      { number: 'LS-2026-0001', token: TOKEN, body: { reference: `mod-04-invoice-billing:draft ${first.body.id}`, actor: 'edit@example' } },
    ]);

    const again = await request(app).post('/api/invoices/import-delivery-note').set('Cookie', as('edit')).send({ delivery_note_number: 'LS-2026-0001' }).expect(200);
    expect(again.body).toMatchObject({ id: first.body.id, imported: false });
    expect(billed).toHaveLength(1);
    // The idempotency key is qualified by the module, so it cannot meet an offer number.
    expect(db.prepare('SELECT origin_offer_number FROM invoices').all()).toEqual([{ origin_offer_number: 'mod-17-orders-delivery:LS-2026-0001' }]);
  });

  it('refuses what is not a delivery note, an unknown one, and a viewer', async () => {
    const app = appWith((db = openDb(':memory:')));
    const offer = await request(app).post('/api/invoices/import-delivery-note').set('Cookie', as('edit')).send({ delivery_note_number: 'AN-2026-0007' }).expect(422);
    expect(offer.body.error).toMatch(/Expected a delivery note/);
    await request(app).post('/api/invoices/import-delivery-note').set('Cookie', as('edit')).send({ delivery_note_number: 'LS-1999-0001' }).expect(404);
    await request(app).post('/api/invoices/import-delivery-note').set('Cookie', as('edit')).send({}).expect(422);
    await request(app).post('/api/invoices/import-delivery-note').set('Cookie', as('view')).send({ delivery_note_number: 'LS-2026-0001' }).expect(403);
    expect(billed).toEqual([]);
  });

  it('the offer route refuses a delivery, so each source bills only its own kind', async () => {
    const app = createApp({
      db: (db = openDb(':memory:')),
      auth,
      seller,
      platform: { ...noopPlatform, fetchOffer: async () => delivery() },
    });
    const res = await request(app).post('/api/invoices/import-offer').set('Cookie', as('edit')).send({ offer_number: 'LS-2026-0001' }).expect(422);
    expect(res.body.error).toMatch(/Expected an accepted offer/);
  });

  it('says plainly when no order source is configured', async () => {
    const app = createApp({ db: (db = openDb(':memory:')), auth, seller });
    await request(app).post('/api/invoices/import-delivery-note').set('Cookie', as('edit')).send({ delivery_note_number: 'LS-2026-0001' }).expect(501);
  });
});
