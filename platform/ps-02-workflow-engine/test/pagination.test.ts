/**
 * Instances and deliveries page, and an instance's status — derived from its
 * events — is filtered in SQL before the page is cut, so `total` is right.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { serviceCaller } from '../server/callers.js';

let app: Express;
let db: Database.Database;
let token: string;
const AT = '2026-07-01T00:00:00.000Z';
const expected = { completed: 0, failed: 0, running: 0 };

beforeAll(async () => {
  db = openDb(':memory:');
  app = createApp({
    db,
    auth: { username: 'admin', password: 'test-pass', secret: 's', ttlHours: 12, secureCookie: false, callers: [serviceCaller('test', 't', ['*'])] },
  });
  const instance = db.prepare(
    "INSERT INTO workflow_instances (workflow_key, workflow_version, input, created_at) VALUES ('wf', 1, '{}', ?)",
  );
  const event = db.prepare('INSERT INTO workflow_events (instance_id, type, payload, created_at) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < 130; i++) {
    const id = Number(instance.run(AT).lastInsertRowid);
    event.run(id, 'created', '{}', AT);
    event.run(id, 'step_entered', JSON.stringify({ step: `s${i}` }), AT);
    if (i % 3 === 0) {
      event.run(id, 'completed', '{}', AT);
      expected.completed++;
    } else if (i % 5 === 0) {
      event.run(id, 'failed', '{}', AT);
      expected.failed++;
    } else expected.running++;
  }
  db.prepare("INSERT INTO webhooks (event_type, url, secret, active, created_at) VALUES ('x', 'http://h', 's', 1, ?)").run(AT);
  const delivery = db.prepare(
    `INSERT INTO webhook_deliveries (webhook_id, event_type, payload, status, attempts, next_attempt_at, created_at, updated_at)
     VALUES (1, 'x', '{}', ?, 0, ?, ?, ?)`,
  );
  for (let i = 0; i < 90; i++) delivery.run(i % 2 ? 'delivered' : 'dead', AT, AT, AT);
  token = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body.token as string;
});

const get = (path: string) => request(app).get(path).set({ Authorization: `Bearer ${token}` });

describe('GET /api/instances paging', () => {
  it('returns 50 by default, newest first, with the total', async () => {
    const res = await get('/api/instances').expect(200);
    expect(res.body.instances).toHaveLength(50);
    expect(res.body).toMatchObject({ total: 130, limit: 50, offset: 0 });
    expect(res.body.instances[0].id).toBe(130);
  });

  it('filters on the derived status before paging, and the summaries agree', async () => {
    for (const status of ['completed', 'failed', 'running'] as const) {
      const res = await get(`/api/instances?status=${status}&limit=200`).expect(200);
      expect(res.body.total).toBe(expected[status]);
      expect(res.body.instances).toHaveLength(expected[status]);
      for (const s of res.body.instances) expect(s.status).toBe(status);
    }
    const one = await get('/api/instances?status=completed&limit=1&offset=0').expect(200);
    expect(one.body.instances[0].current_step).toMatch(/^s\d+$/);
  });

  it('pages in a stable order with no row twice', async () => {
    const ids: number[] = [];
    for (let offset = 0; offset < 130; offset += 40) {
      ids.push(...(await get(`/api/instances?limit=40&offset=${offset}`).expect(200)).body.instances.map((i: { id: number }) => i.id));
    }
    expect(ids).toEqual(Array.from({ length: 130 }, (_, i) => 130 - i));
  });

  it('refuses a limit above 200 and an unknown status', async () => {
    await get('/api/instances?limit=201').expect(422);
    await get('/api/instances?offset=-3').expect(422);
    await get('/api/instances?status=sleeping').expect(422);
  });
});

describe('GET /api/deliveries paging', () => {
  it('pages and counts with the status filter applied', async () => {
    const all = await get('/api/deliveries').expect(200);
    expect(all.body.deliveries).toHaveLength(50);
    expect(all.body.total).toBe(90);
    const dead = await get('/api/deliveries?status=dead&limit=10&offset=40').expect(200);
    expect(dead.body).toMatchObject({ total: 45, limit: 10, offset: 40 });
    expect(dead.body.deliveries).toHaveLength(5);
    await get('/api/deliveries?limit=500').expect(422);
  });
});
