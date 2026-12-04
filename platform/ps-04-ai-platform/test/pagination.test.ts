/** The completions log pages: one row per model call, and it grows. */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { serviceCaller } from '../server/callers.js';

const svc = { 'X-Service-Token': 'test-service' };
let app: Express;

beforeAll(() => {
  const db = openDb(':memory:');
  app = createApp({
    db,
    auth: { username: 'admin', password: 'p', secret: 's', ttlHours: 12, secureCookie: false, callers: [serviceCaller('test', 'test-service', ['*'])] },
  });
  const insert = db.prepare(
    `INSERT INTO completions (provider, model, request, response, created_at)
     VALUES ('mock', 'm', '{}', '{}', '2026-01-01T00:00:00.000Z')`,
  );
  for (let i = 0; i < 130; i++) insert.run();
});

const get = (qs: string) => request(app).get(`/api/completions${qs}`).set(svc);

describe('GET /api/completions paging', () => {
  it('returns 50 newest by default with the total', async () => {
    const res = await get('').expect(200);
    expect(res.body.completions).toHaveLength(50);
    expect(res.body).toMatchObject({ total: 130, limit: 50, offset: 0 });
    expect(res.body.completions[0].id).toBe(130);
  });

  it('slices with limit and offset in a stable order', async () => {
    const ids: number[] = [];
    for (let offset = 0; offset < 130; offset += 45) {
      ids.push(...(await get(`?limit=45&offset=${offset}`).expect(200)).body.completions.map((c: { id: number }) => c.id));
    }
    expect(ids).toEqual(Array.from({ length: 130 }, (_, i) => 130 - i));
  });

  it('refuses a limit above 200', async () => {
    await get('?limit=201').expect(422);
    await get('?offset=-1').expect(422);
  });
});
