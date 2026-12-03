/** `GET /api/events` pages with the convention every service shares. */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { recordEvent } from '../server/audit.js';
import { serviceCaller } from '../server/callers.js';

let app: Express;
let token: string;

beforeAll(async () => {
  const db = openDb(':memory:');
  app = createApp({
    db,
    auth: { username: 'admin', password: 'test-pass', secret: 's', ttlHours: 12, secureCookie: false, callers: [serviceCaller('test', 't', ['*'])] },
  });
  const at = Date.parse('2026-07-01T00:00:00Z');
  for (let i = 0; i < 140; i++) {
    recordEvent(db, { actor: i % 4 === 0 ? 'ada' : 'bob', action: 'update', resource: `invoice/${i}` }, at);
  }
  token = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body.token as string;
});

const get = (qs: string) => request(app).get(`/api/events${qs}`).set({ Authorization: `Bearer ${token}` });

describe('GET /api/events paging', () => {
  it('returns 50 newest by default with the total', async () => {
    const res = await get('').expect(200);
    expect(res.body.events).toHaveLength(50);
    expect(res.body).toMatchObject({ total: 140, limit: 50, offset: 0 });
  });

  it('counts with the filter applied before the page is cut', async () => {
    const res = await get('?actor=ada&limit=10&offset=30').expect(200);
    expect(res.body).toMatchObject({ total: 35, limit: 10, offset: 30 });
    expect(res.body.events).toHaveLength(5);
    for (const e of res.body.events) expect(e.actor).toBe('ada');
  });

  it('pages in a stable order with no event twice', async () => {
    const ids: number[] = [];
    for (let offset = 0; offset < 140; offset += 60) {
      ids.push(...(await get(`?limit=60&offset=${offset}`).expect(200)).body.events.map((e: { id: number }) => e.id));
    }
    expect(ids).toEqual(Array.from({ length: 140 }, (_, i) => 140 - i));
  });

  it('refuses a limit above 200', async () => {
    await get('?limit=201').expect(422);
    await get('?offset=-1').expect(422);
  });
});
