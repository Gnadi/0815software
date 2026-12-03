/**
 * Orders, downloads, statements, bookings and exchanges page with the shared
 * convention. Filters apply before the page is cut, so `total` counts every
 * match; an order's folded status, read for a whole page in one query, must
 * still agree with the single read.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { serviceCaller } from '../server/callers.js';

const SERVICE = { 'X-Service-Token': 'test-service' };
const AT = '2026-08-15T10:00:00Z';
let app: Express;
let db: Database.Database;
let session: string;

function connection(key: string): number {
  return Number(
    db
      .prepare(
        `INSERT INTO bank_connections (key, display_name, bank_key, url, host_id, partner_id, user_id, created_at)
         VALUES (?, ?, 'generic', 'https://bank.test/ebics', 'HOST', 'PARTNER', 'USER', ?)`,
      )
      .run(key, key, AT).lastInsertRowid,
  );
}

beforeAll(async () => {
  db = openDb(':memory:');
  app = createApp({
    db,
    auth: { username: 'admin', password: 'test-pass', secret: 's', ttlHours: 12, secureCookie: false, callers: [serviceCaller('test', 'test-service', ['*'])] },
    keySecret: '55'.repeat(32),
  });
  const main = connection('main');
  const other = connection('other');

  const order = db.prepare(
    `INSERT INTO orders (connection_id, public_id, msg_id, btf, payload_sha256, created_at)
     VALUES (?, ?, ?, '{"service":"SCT"}', 'x', ?)`,
  );
  const orderEvent = db.prepare('INSERT INTO order_events (order_id, type, meta, created_at) VALUES (?, ?, ?, ?)');
  const exchange = db.prepare(
    `INSERT INTO bank_exchanges (connection_id, order_id, phase, url, request, started_at, finished_at, duration_ms)
     VALUES (?, ?, 'order.transfer', 'https://bank.test', '<x/>', ?, ?, 1)`,
  );
  for (let i = 0; i < 110; i++) {
    const conn = i % 5 === 0 ? other : main;
    const id = Number(order.run(conn, `ord_${i}`, `MSG-${i}`, AT).lastInsertRowid);
    orderEvent.run(id, 'submitted', '{}', AT);
    if (i % 2 === 0) orderEvent.run(id, 'accepted', JSON.stringify({ message: `ok ${i}` }), AT);
    exchange.run(conn, id, AT, AT);
  }

  const download = db.prepare(
    `INSERT INTO downloads (connection_id, public_id, kind, btf, sha256, byte_length, content, fetched_at)
     VALUES (?, ?, ?, '{"service":"EOP"}', ?, 1, x'00', ?)`,
  );
  const statement = db.prepare(
    `INSERT INTO statements (download_id, connection_id, public_id, version, message_id, statement_id, account_iban, entry_count, stored_at)
     VALUES (?, ?, ?, '08', ?, ?, 'AT611904300234573201', 2, ?)`,
  );
  const entry = db.prepare(
    `INSERT INTO statement_entries (statement_id, seq, amount, amount_hundredths, currency, credit, status, booking_date)
     VALUES (?, ?, '10.00', 1000, 'EUR', ?, 'BOOK', ?)`,
  );
  for (let i = 0; i < 70; i++) {
    const dl = Number(download.run(main, `dl_${i}`, i % 2 ? 'statement' : 'status', `sha${i}`, AT).lastInsertRowid);
    if (i % 2) {
      const st = Number(statement.run(dl, main, `stm_${i}`, `M${i}`, `S${i}`, AT).lastInsertRowid);
      // Every booking on one date: only the id tiebreaker orders the pages.
      entry.run(st, 1, 1, '2026-08-15');
      entry.run(st, 2, 0, '2026-08-15');
    }
  }
  session = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body.token as string;
});

const svc = (path: string) => request(app).get(path).set(SERVICE);
const admin = (path: string) => request(app).get(path).set({ Authorization: `Bearer ${session}` });

/** Walk every page and return the ids, to check nothing repeats or goes missing. */
async function walk(get: (path: string) => request.Test, path: string, key: string, id: string, size: number): Promise<string[]> {
  const ids: string[] = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let offset = 0; ; offset += size) {
    const res = await get(`${path}${sep}limit=${size}&offset=${offset}`).expect(200);
    ids.push(...res.body[key].map((r: Record<string, unknown>) => String(r[id])));
    if (offset + size >= res.body.total) return ids;
  }
}

describe('PS-12 list paging', () => {
  it('pages orders, folding each page’s status like the single read', async () => {
    const res = await svc('/api/orders').expect(200);
    expect(res.body.orders).toHaveLength(50);
    expect(res.body).toMatchObject({ total: 110, limit: 50, offset: 0 });
    for (const o of res.body.orders.slice(0, 10)) {
      const one = (await svc(`/api/orders/${o.public_id}`).expect(200)).body;
      expect(o.status).toBe(one.status);
      expect(o.message).toBe(one.message);
      expect(o.connection).toBe(one.connection);
    }
    const other = await svc('/api/orders?connection=other&limit=5&offset=20').expect(200);
    expect(other.body).toMatchObject({ total: 22, limit: 5, offset: 20 });
    expect(other.body.orders).toHaveLength(2);
    const ids = await walk(svc, '/api/orders', 'orders', 'public_id', 30);
    expect(new Set(ids).size).toBe(110);
  });

  it('pages downloads with the kind filter counted', async () => {
    const res = await svc('/api/downloads?kind=statement&limit=10&offset=30').expect(200);
    expect(res.body).toMatchObject({ total: 35, limit: 10, offset: 30 });
    expect(res.body.downloads).toHaveLength(5);
    expect(res.body.downloads[0].connection).toBe('main');
    expect(new Set(await walk(svc, '/api/downloads', 'downloads', 'public_id', 25)).size).toBe(70);
  });

  it('pages statements, with connection and download joined in', async () => {
    const res = await svc('/api/statements').expect(200);
    expect(res.body).toMatchObject({ total: 35, limit: 50, offset: 0 });
    expect(res.body.statements[0]).toMatchObject({ connection: 'main', download: expect.stringMatching(/^dl_/) });
    expect(new Set(await walk(svc, '/api/statements', 'statements', 'public_id', 10)).size).toBe(35);
  });

  it('pages bookings on one date in a stable order, total counted with the filter', async () => {
    const all = await svc('/api/entries').expect(200);
    expect(all.body).toMatchObject({ total: 70, limit: 50, offset: 0 });
    const credits = await svc('/api/entries?credit=true&limit=200').expect(200);
    expect(credits.body.total).toBe(35);
    expect(credits.body.entries).toHaveLength(35);
    const pages = await walk(svc, '/api/entries', 'entries', 'statement', 20);
    const seqs = await walk(svc, '/api/entries', 'entries', 'seq', 20);
    const pairs = pages.map((s, i) => `${s}/${seqs[i]}`);
    expect(new Set(pairs).size).toBe(70);
  });

  it('pages the exchange log for an operator', async () => {
    const res = await admin('/api/exchanges?connection=main&limit=40').expect(200);
    expect(res.body).toMatchObject({ total: 88, limit: 40, offset: 0 });
    expect(new Set(await walk(admin, '/api/exchanges', 'exchanges', 'id', 45)).size).toBe(110);
  });

  it('refuses a limit above 200 and a negative offset on every list', async () => {
    for (const path of ['/api/orders', '/api/downloads', '/api/statements', '/api/entries']) {
      await svc(`${path}?limit=201`).expect(422);
      await svc(`${path}?offset=-1`).expect(422);
    }
    await admin('/api/exchanges?limit=201').expect(422);
  });
});
