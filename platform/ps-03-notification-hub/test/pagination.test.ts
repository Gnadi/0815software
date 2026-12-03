/**
 * Messages and a person's notifications page; filters apply before the page
 * is cut, so `total` counts what matches, not what was returned.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { serviceCaller } from '../server/callers.js';

const svc = { 'X-Service-Token': 'test-service' };
const AT = '2026-11-09T10:00:00.000Z';
let app: Express;
let db: Database.Database;
let token: string;
let sentBefore: number;
let messagesBefore: number;

beforeAll(async () => {
  db = openDb(':memory:');
  seed(db);
  app = createApp({
    db,
    auth: { username: 'admin', password: 'test-pass', secret: 's', ttlHours: 12, secureCookie: false, callers: [serviceCaller('test', 'test-service', ['*'])] },
  });
  sentBefore = (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE status = 'sent'").get() as { n: number }).n;
  messagesBefore = (db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n;
  const channel = (db.prepare('SELECT id FROM channels ORDER BY id LIMIT 1').get() as { id: number }).id;
  const msg = db.prepare(
    `INSERT INTO messages (channel_id, to_address, body, status, next_attempt_at, created_at, updated_at)
     VALUES (?, 'x@acme.test', 'b', ?, ?, ?, ?)`,
  );
  for (let i = 0; i < 100; i++) msg.run(channel, i % 4 === 0 ? 'sent' : 'dead', AT, AT, AT);
  const ev = db.prepare(
    `INSERT INTO notify_events (module, kind, category, urgency, recipient, title, idempotency_key, state, created_at)
     VALUES ('m', 'k', 'c', 'badge', ?, 't', ?, ?, ?)`,
  );
  for (let i = 0; i < 80; i++) ev.run('ada@acme.test', `k${i}`, i % 10 === 0 ? 'muted' : 'counted', AT);
  for (let i = 0; i < 5; i++) ev.run('bob@acme.test', `b${i}`, 'counted', AT);
  token = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body.token as string;
});

describe('GET /api/messages paging', () => {
  const get = (qs: string) => request(app).get(`/api/messages${qs}`).set({ Authorization: `Bearer ${token}` });

  it('returns 50 by default with the total', async () => {
    const res = await get('').expect(200);
    expect(res.body.messages).toHaveLength(50);
    expect(res.body).toMatchObject({ total: messagesBefore + 100, limit: 50, offset: 0 });
  });

  it('counts with the status filter and pages in a stable order', async () => {
    const res = await get('?status=sent&limit=10&offset=20').expect(200);
    expect(res.body.total).toBe(sentBefore + 25);
    const all = (await get('?limit=200').expect(200)).body.messages.map((m: { id: number }) => m.id);
    const a = (await get('?limit=60').expect(200)).body.messages.map((m: { id: number }) => m.id);
    const b = (await get('?limit=60&offset=60').expect(200)).body.messages.map((m: { id: number }) => m.id);
    expect([...a, ...b]).toEqual(all.slice(0, a.length + b.length));
  });

  it('refuses a limit above 200', async () => {
    await get('?limit=201').expect(422);
    await get('?offset=x').expect(422);
  });
});

describe('GET /api/notifications paging', () => {
  const get = (qs: string) => request(app).get(`/api/notifications?recipient=ada@acme.test${qs}`).set(svc);

  it('pages the person’s unmuted notifications and counts only theirs', async () => {
    const first = await get('').expect(200);
    expect(first.body.notifications).toHaveLength(50);
    expect(first.body).toMatchObject({ total: 72, limit: 50, offset: 0 });
    const rest = await get('&offset=50').expect(200);
    expect(rest.body.notifications).toHaveLength(22);
    const ids = [...first.body.notifications, ...rest.body.notifications].map((n: { id: number }) => n.id);
    expect(new Set(ids).size).toBe(72);
    expect(ids).toEqual([...ids].sort((x, y) => y - x));
    await get('&limit=1000').expect(422);
  });
});
