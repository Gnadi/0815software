/** The inbound webhook log and the sync-job list page: both grow per event. */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { loadKey } from '../server/crypto.js';
import { serviceCaller } from '../server/callers.js';

const AT = '2026-01-01T00:00:00.000Z';
let app: Express;
let token: string;

beforeAll(async () => {
  const db = openDb(':memory:');
  app = createApp({
    db,
    auth: { username: 'admin', password: 'test-pass', secret: 's', ttlHours: 12, secureCookie: false, callers: [serviceCaller('test', 't', ['*'])] },
    encryptionKey: loadKey('11'.repeat(32)),
    webhookSecret: 'whsec-test',
  });
  db.prepare(
    `INSERT INTO connections (provider, name, credentials_encrypted, created_at, updated_at) VALUES ('stripe', 'c', 'x', ?, ?)`,
  ).run(AT, AT);
  const event = db.prepare(
    `INSERT INTO webhook_events (provider, signature_valid, payload, received_at) VALUES ('stripe', 1, '{}', ?)`,
  );
  for (let i = 0; i < 110; i++) event.run(AT);
  const job = db.prepare(`INSERT INTO sync_jobs (connection_id, kind, created_at, updated_at) VALUES (1, 'k', ?, ?)`);
  for (let i = 0; i < 70; i++) job.run(AT, AT);
  token = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body.token as string;
});

const get = (path: string) => request(app).get(path).set({ Authorization: `Bearer ${token}` });

describe.each([
  ['/api/webhook-events', 'webhook_events', 110],
  ['/api/sync-jobs', 'sync_jobs', 70],
] as const)('GET %s paging', (path, key, total) => {
  it('returns 50 newest by default with the total', async () => {
    const res = await get(path).expect(200);
    expect(res.body[key]).toHaveLength(50);
    expect(res.body).toMatchObject({ total, limit: 50, offset: 0 });
    expect(res.body[key][0].id).toBe(total);
  });

  it('slices with limit and offset in a stable order', async () => {
    const ids: number[] = [];
    for (let offset = 0; offset < total; offset += 30) {
      ids.push(...(await get(`${path}?limit=30&offset=${offset}`).expect(200)).body[key].map((r: { id: number }) => r.id));
    }
    expect(ids).toEqual(Array.from({ length: total }, (_, i) => total - i));
  });

  it('refuses a limit above 200', async () => {
    await get(`${path}?limit=201`).expect(422);
    await get(`${path}?limit=abc`).expect(422);
  });
});
