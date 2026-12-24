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
import { buildPlatform, noopPlatform, type AuditInfo } from '../server/platform.js';
import { retryReturns } from '../server/stock.js';
import { collectInbox } from '../server/inbox-rules.js';
import type { SellerConfig } from '../server/config.js';

/**
 * A delivery note written wrongly or twice: cancelled, its goods back in
 * MOD-03 (a stand-in over real HTTP), its quantities open on the order again.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false };
const TOKEN = 'machine-token';
const ENV_SELLER: SellerConfig = { name: 'Env GmbH', addressLines: ['Envgasse 1', '1010 Wien'], vatId: 'ATU11111111' };
const as = (access: AccessLevel, actor = `${access}@example`) => `${COOKIE_NAME}=${openSessions(db, auth).create(actor, access)}`;

/** A stand-in MOD-03: stock per SKU in MUC-1, goods issues idempotent on reference. */
let server: Server | null;
let inventoryUrl: string;
let stock: Record<string, number>;
let issues: { reference: string; actor: string; warehouse_code: string; lines: { sku: string; quantity: number }[]; token: unknown }[];
/** What the stand-in holds reserved, per order: the last PUT, or null once released. */
let reservations: Record<string, { actor: string; lines: { sku: string; quantity: number }[] } | null>;
let inventoryDown: boolean;

function startInventory(): Promise<void> {
  server = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (inventoryDown) return reply(503, { error: 'Inventory is down' });
    if (req.headers['x-service-token'] !== TOKEN) return reply(401, { error: 'Service token required' });
    if ((req.method === 'PUT' && req.url === '/api/reservations') || (req.method === 'POST' && req.url === '/api/reservations/release')) {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw);
        if (req.method === 'POST') {
          reservations[body.reference] = null;
          return reply(200, { released: 1 });
        }
        reservations[body.reference] = { actor: body.actor, lines: body.lines };
        const short = body.lines
          .filter((l: { sku: string; quantity: number }) => (stock[l.sku] ?? 0) < l.quantity)
          .map((l: { sku: string; quantity: number }) => ({ sku: l.sku, open: l.quantity, available: stock[l.sku] ?? 0, missing: l.quantity - (stock[l.sku] ?? 0) }));
        reply(200, { reservations: [], short });
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/api/goods-issues/warehouses') {
      return reply(200, { warehouses: [{ code: 'MUC-1', name: 'Main' }, { code: 'HH-1', name: 'Hamburg' }] });
    }
    if (req.method === 'POST' && req.url === '/api/goods-issues/cancel') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const at = issues.findIndex((i) => i.reference === JSON.parse(raw).reference);
        for (const l of issues[at]?.lines ?? []) stock[l.sku]! += l.quantity;
        if (at >= 0) issues.splice(at, 1);
        reply(200, { booked: at >= 0 });
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/api/goods-issues') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw);
        if (issues.some((i) => i.reference === body.reference)) return reply(200, { replayed: true });
        const short = body.lines.find((l: { sku: string; quantity: number }) => (stock[l.sku] ?? 0) < l.quantity);
        if (short) {
          return reply(422, { error: 'The goods cannot be issued', details: [{ field: 'lines[0].quantity', message: `Only ${stock[short.sku] ?? 0} of ${short.sku} in MUC-1, not ${short.quantity}` }] });
        }
        for (const l of body.lines) stock[l.sku]! -= l.quantity;
        issues.push({ ...body, token: req.headers['x-service-token'] });
        reply(201, { replayed: false });
      });
      return;
    }
    reply(404, { error: 'not found' });
  });
  return new Promise((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
}

let db: Database.Database;
let app: Express;
let audits: AuditInfo[];

function boot(url: string | undefined): void {
  db = openDb(':memory:');
  audits = [];
  app = createApp({
    db,
    auth,
    serviceToken: TOKEN,
    seller: ENV_SELLER,
    platform: { ...buildPlatform({ inventoryUrl: url, serviceToken: 'own-platform-token', peerToken: TOKEN }), audit: async (info) => void audits.push(info) },
  });
}

beforeEach(async () => {
  stock = { 'CH-100': 20, 'DK-200': 1 };
  issues = [];
  reservations = {};
  inventoryDown = false;
  await startInventory();
  inventoryUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  boot(inventoryUrl);
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});


const order = async () =>
  (await request(app).post('/api/orders').set('Cookie', as('edit')).send({
    customer: { name: 'Kunde GmbH', address: 'Hauptplatz 1\n8010 Graz' },
    lines: [{ sku: 'CH-100', description: 'Bürostuhl', quantity: 10, unit_price_cents: 24900, vat_rate: 20 }],
  }).expect(201)).body;
const get = async (id: number) => (await request(app).get(`/api/orders/${id}`).set('Cookie', as('view')).expect(200)).body;
const deliver = (o: { id: number; lines: { id: number }[] }, quantity: number, request_key?: string) =>
  request(app).post(`/api/orders/${o.id}/delivery-notes`).set('Cookie', as('edit')).send({ request_key, lines: [{ order_line_id: o.lines[0]!.id, quantity }] });
const cancel = (id: number, level: AccessLevel = 'manage', reason = 'twice') =>
  request(app).post(`/api/delivery-notes/${id}/cancel`).set('Cookie', as(level)).send({ reason });
const settings = (values: Record<string, unknown>) =>
  request(app).put('/api/settings').set('Cookie', as('manage')).send({ stock_warehouse: 'MUC-1', ...values }).expect(200);

describe('a delivery note whose lines cannot be written', () => {
  it('is not there at all, and its number goes to the next one', async () => {
    const o = await order();
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON delivery_note_lines BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await deliver(o, 3).expect(500);
    db.exec('DROP TRIGGER broken');
    expect(db.prepare('SELECT COUNT(*) AS n FROM delivery_notes').get()).toEqual({ n: 0 });
    expect((await deliver(o, 3).expect(201)).body.number).toMatch(/-0001$/);
  });
});

describe('the same form sent twice', () => {
  it('writes one delivery note, and is not mistaken for another delivery', async () => {
    const o = await order();
    const first = (await deliver(o, 3, 'k1').expect(201)).body;
    expect((await deliver(o, 3, 'k1').expect(200)).body.number).toBe(first.number);
    expect((await get(o.id)).lines[0].remaining_quantity).toBe(7);
    // Changed after a lost answer: neither delivery is dropped silently.
    expect((await deliver(o, 4, 'k1').expect(409)).body.error).toContain(first.number);
    await deliver(o, 3, 'k2').expect(201);
    expect((await get(o.id)).lines[0].remaining_quantity).toBe(4);
  });
});

describe('a cancelled delivery note', () => {
  it('delivers and bills nothing, keeps its number and says who and why', async () => {
    const o = await order();
    const note = (await deliver(o, 10).expect(201)).body;
    expect((await get(o.id)).status).toBe('delivered');
    await cancel(note.id, 'edit').expect(403);
    await cancel(note.id, 'manage', ' ').expect(422);
    expect((await cancel(note.id).expect(200)).body).toMatchObject({ number: note.number, cancelled_by: 'manage@example', cancel_reason: 'twice', lines: [{ quantity: 10 }] });
    await cancel(note.id).expect(409);

    const after = await get(o.id);
    expect(after).toMatchObject({ status: 'open', delivery_note_count: 0, lines: [{ delivered_quantity: 0, remaining_quantity: 10 }] });
    expect(after.events.at(-1)).toMatchObject({ type: 'delivery_cancelled', detail: `${note.number}: twice`, actor: 'manage@example' });
    const list = (await request(app).get('/api/orders?status=open').set('Cookie', as('view')).expect(200)).body;
    expect(list.orders[0]).toMatchObject({ status: 'open', delivery_note_count: 0 });
    const summary = (await request(app).get('/api/summary').set('X-Service-Token', TOKEN).expect(200)).body;
    expect(summary.tiles.map((t: { value: string }) => t.value)).toEqual(['1', '0']);
    expect(collectInbox(db, 'x', 'edit').count).toBe(1);
    await request(app).get(`/api/delivery-notes/${note.number}/transfer`).set('X-Service-Token', TOKEN).expect(409);
    const pdf = await request(app).get(`/api/delivery-notes/${note.id}/pdf`).set('Cookie', as('view')).buffer().parse((r, done) => { let s = ''; r.on('data', (c) => (s += c)); r.on('end', () => done(null, s)); });
    expect(pdf.body).toContain('CANCELLED');
    // The next one takes the next number.
    expect((await deliver(o, 7).expect(201)).body.number).not.toBe(note.number);
  });

  it('is refused once billed, until that invoice is gone', async () => {
    const o = await order();
    const note = (await deliver(o, 3).expect(201)).body;
    const billing = (what: string) => request(app).post(`/api/delivery-notes/${note.number}/${what}`).set('X-Service-Token', TOKEN).send({ reference: 'mod-04:7', actor: 'b' }).expect(200);
    await billing('invoiced');
    expect((await cancel(note.id).expect(409)).body.error).toContain('mod-04:7');
    await billing('invoice-withdrawn');
    await cancel(note.id).expect(200);
  });

  it('gives its goods back to MOD-03 and reserves them for the order again', async () => {
    await settings({ stock_booking: true, stock_reservation: true });
    const o = await order();
    const note = (await deliver(o, 10).expect(201)).body;
    expect(stock['CH-100']).toBe(10);
    expect(reservations[o.number]).toBeNull();
    expect((await cancel(note.id).expect(200)).body).toMatchObject({ stock_returned_at: expect.any(String), stock_return_error: null });
    expect(stock['CH-100']).toBe(20);
    expect(reservations[o.number]!.lines).toEqual([{ sku: 'CH-100', quantity: 10 }]);
  });

  it('is cancelled while MOD-03 is away; the goods go back later, once', async () => {
    await settings({ stock_booking: true });
    const o = await order();
    const note = (await deliver(o, 4).expect(201)).body;
    inventoryDown = true;
    expect((await cancel(note.id).expect(200)).body).toMatchObject({ stock_returned_at: null, stock_return_error: 'Inventory is down' });
    expect(await retryReturns(db, buildPlatform({ inventoryUrl, serviceToken: undefined, peerToken: TOKEN }))).toBe(0);
    inventoryDown = false;
    expect(await retryReturns(db, buildPlatform({ inventoryUrl, serviceToken: undefined, peerToken: TOKEN }))).toBe(1);
    expect(stock['CH-100']).toBe(20);
    await request(app).post(`/api/delivery-notes/${note.id}/book-stock`).set('Cookie', as('edit')).send({}).expect(200);
    expect(stock['CH-100']).toBe(20);
    expect((await get(o.id)).events.map((e: { type: string }) => e.type)).toEqual(['confirmed', 'delivered', 'stock_booked', 'delivery_cancelled', 'stock_return_failed', 'stock_returned']);
  });
});
