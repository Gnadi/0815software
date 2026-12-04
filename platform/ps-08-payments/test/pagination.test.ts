/**
 * Intents and the ledger page. An intent's status is folded from its events;
 * the list loads the page's events in one query, so each summary must still
 * agree with the single-intent read that folds them one by one.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { createIntent } from '../server/payments.js';
import { serviceCaller } from '../server/callers.js';

const svc = { 'X-Service-Token': 'test-service' };
const AT = '2026-07-01T00:00:00.000Z';
let app: Express;
let db: Database.Database;

beforeAll(() => {
  db = openDb(':memory:');
  app = createApp({
    db,
    auth: { username: 'a', password: 'p', secret: 's', ttlHours: 12, secureCookie: false, callers: [serviceCaller('test', 'test-service', ['*'])] },
    webhookSecret: 'whsec',
  });
  const event = db.prepare('INSERT INTO intent_events (intent_id, type, amount_minor, meta, created_at) VALUES (?, ?, ?, ?, ?)');
  const ledger = db.prepare(
    `INSERT INTO ledger_entries (intent_id, direction, amount_minor, reason, created_at) VALUES (?, 'credit', 1000, 'charge', ?)`,
  );
  for (let i = 0; i < 120; i++) {
    const { row } = createIntent(db, { reference: `r${i}`, amountMinor: 1000, currency: 'EUR', provider: 'mock', idempotencyKey: null });
    if (i % 2 === 0) {
      event.run(row.id, 'succeeded', null, '{}', AT);
      ledger.run(row.id, AT);
    }
    if (i % 6 === 0) event.run(row.id, 'refunded', 400, '{}', AT);
    if (i % 5 === 1) event.run(row.id, 'failed', null, '{}', AT);
  }
});

describe('GET /api/intents paging', () => {
  const get = (qs: string) => request(app).get(`/api/intents${qs}`).set(svc);

  it('returns 50 newest by default with the total', async () => {
    const res = await get('').expect(200);
    expect(res.body.intents).toHaveLength(50);
    expect(res.body).toMatchObject({ total: 120, limit: 50, offset: 0 });
    expect(res.body.intents[0].id).toBe(120);
  });

  it('folds each status exactly as the single read does', async () => {
    const res = await get('?limit=30&offset=60').expect(200);
    for (const intent of res.body.intents) {
      const one = (await request(app).get(`/api/intents/${intent.id}`).set(svc).expect(200)).body;
      expect(intent.status).toBe(one.status);
      expect(intent.amount_refunded_minor).toBe(one.amount_refunded_minor);
    }
    expect(new Set(res.body.intents.map((i: { status: string }) => i.status))).toEqual(
      new Set(['partially_refunded', 'succeeded', 'failed', 'requires_payment']),
    );
  });

  it('pages in a stable order and refuses a limit above 200', async () => {
    const ids: number[] = [];
    for (let offset = 0; offset < 120; offset += 50) {
      ids.push(...(await get(`?offset=${offset}`).expect(200)).body.intents.map((i: { id: number }) => i.id));
    }
    expect(ids).toEqual(Array.from({ length: 120 }, (_, i) => 120 - i));
    await get('?limit=201').expect(422);
    await get('?offset=-1').expect(422);
  });
});

describe('GET /api/ledger paging', () => {
  it('pages the ledger with its total', async () => {
    const res = await request(app).get('/api/ledger?limit=25&offset=50').set(svc).expect(200);
    expect(res.body).toMatchObject({ total: 60, limit: 25, offset: 50 });
    expect(res.body.ledger).toHaveLength(10);
    await request(app).get('/api/ledger?limit=999').set(svc).expect(422);
  });
});
