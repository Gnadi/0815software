import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import type { AuthConfig } from '../server/auth.js';

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-password',
  secret: 'test-secret',
  ttlHours: 1,
  secureCookie: false,
};

let app: Express;
let cookie: string;

// 130 customers, every third one active: enough for three default pages, and
// the status column is full of ties — the case an ORDER BY without an id
// tiebreaker pages unstably.
beforeAll(async () => {
  const db = openDb(':memory:');
  const insert = db.prepare('INSERT INTO customers (name, email, status) VALUES (?, ?, ?)');
  for (let i = 1; i <= 130; i += 1) {
    insert.run(`Customer ${String(i).padStart(3, '0')}`, `c${i}@example.com`, i % 3 === 0 ? 'active' : 'prospect');
  }
  app = createApp({ db, auth });
  const res = await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' });
  cookie = res.headers['set-cookie']![0]!.split(';')[0]!;
});

const get = (path: string) => request(app).get(path).set('Cookie', cookie);

describe('GET /api/:resource pages with limit/offset', () => {
  it('returns 50 rows by default with the total of all of them', async () => {
    const res = await get('/api/customers');
    expect(res.status).toBe(200);
    expect(res.body.rows).toHaveLength(50);
    expect(res.body).toMatchObject({ total: 130, limit: 50, offset: 0 });
  });

  it('slices by limit and offset', async () => {
    const res = await get('/api/customers?limit=10&offset=125');
    expect(res.body.rows.map((r: { id: number }) => r.id)).toEqual([126, 127, 128, 129, 130]);
    expect(res.body).toMatchObject({ total: 130, limit: 10, offset: 125 });
  });

  it('counts the filtered rows, not the page', async () => {
    const res = await get('/api/customers?f_status=active&limit=5');
    expect(res.body.rows).toHaveLength(5);
    expect(res.body.total).toBe(43);
  });

  it('refuses a limit above 200 and malformed values with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=-1', 'limit=1.5', 'offset=-1', 'offset=abc']) {
      expect((await get(`/api/customers?${q}`)).status, q).toBe(422);
    }
    expect((await get('/api/customers?limit=200')).status).toBe(200);
  });

  it('keeps a stable order across pages when the sort column has ties', async () => {
    const seen: number[] = [];
    for (let offset = 0; offset < 130; offset += 50) {
      const res = await get(`/api/customers?sort=status&dir=desc&offset=${offset}`);
      seen.push(...res.body.rows.map((r: { id: number }) => r.id));
    }
    expect(seen).toHaveLength(130);
    expect(new Set(seen).size).toBe(130);
  });
});
