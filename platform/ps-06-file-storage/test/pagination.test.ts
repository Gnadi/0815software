/** A bucket's object list pages, counting only that bucket's objects. */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { createBucket, putObject } from '../server/storage.js';
import { serviceCaller } from '../server/callers.js';

const svc = { 'X-Service-Token': 'test-service' };
let app: Express;

beforeAll(() => {
  const db = openDb(':memory:');
  app = createApp({
    db,
    auth: { username: 'a', password: 'p', secret: 's', ttlHours: 12, secureCookie: false, callers: [serviceCaller('test', 'test-service', ['*'])] },
    signingSecret: 'sign',
  });
  const now = Date.parse('2026-07-01T00:00:00Z');
  createBucket(db, 'docs', now);
  createBucket(db, 'other', now);
  for (let i = 0; i < 120; i++) {
    putObject(db, { bucket: 'docs', key: `k${String(i).padStart(3, '0')}`, content: Buffer.from('x'), metadata: {} }, now);
  }
  for (let i = 0; i < 7; i++) putObject(db, { bucket: 'other', key: `o${i}`, content: Buffer.from('y'), metadata: {} }, now);
});

const get = (qs: string) => request(app).get(`/api/objects/docs${qs}`).set(svc);

describe('GET /api/objects/:bucket paging', () => {
  it('returns 50 by default with the bucket’s own total', async () => {
    const res = await get('').expect(200);
    expect(res.body.objects).toHaveLength(50);
    expect(res.body).toMatchObject({ total: 120, limit: 50, offset: 0 });
  });

  it('slices by key in a stable order', async () => {
    const keys: string[] = [];
    for (let offset = 0; offset < 120; offset += 35) {
      keys.push(...(await get(`?limit=35&offset=${offset}`).expect(200)).body.objects.map((o: { key: string }) => o.key));
    }
    expect(keys).toEqual(Array.from({ length: 120 }, (_, i) => `k${String(i).padStart(3, '0')}`));
  });

  it('refuses a limit above 200', async () => {
    await get('?limit=201').expect(422);
    await get('?offset=-5').expect(422);
  });
});
