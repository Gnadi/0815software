/**
 * `GET /api/users` pages: an organization's people grow with it, and the
 * admin screen asked for every one of them on each load.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';

const as = (t: string) => ({ Authorization: `Bearer ${t}` });

let app: Express;
let db: Database.Database;
let token: string;
let orgUsers: number;

beforeAll(async () => {
  db = openDb(':memory:');
  await seed(db);
  app = createApp({ db, session: { secret: 'test-secret', ttlHours: 12, secureCookie: false } });
  const org = db.prepare("SELECT id FROM organizations WHERE slug = 'acme'").get() as { id: number };
  // One shared timestamp: only the id tiebreaker keeps the order stable.
  const insert = db.prepare(
    "INSERT INTO users (org_id, email, name, password_hash, created_at) VALUES (?, ?, ?, 'x', '2026-01-01T00:00:00.000Z')",
  );
  for (let i = 0; i < 120; i++) insert.run(org.id, `bulk${i}@acme.test`, `Bulk ${i}`);
  orgUsers = (db.prepare('SELECT COUNT(*) AS n FROM users WHERE org_id = ?').get(org.id) as { n: number }).n;
  token = (await request(app).post('/api/login').send({ org_slug: 'acme', email: 'owner@acme.test', password: 'demo-owner' }))
    .body.token as string;
});

const page = (qs: string) => request(app).get(`/api/users${qs}`).set(as(token));

describe('GET /api/users paging', () => {
  it('returns 50 by default with the org-scoped total', async () => {
    const res = await page('').expect(200);
    expect(res.body.users).toHaveLength(50);
    expect(res.body).toMatchObject({ total: orgUsers, limit: 50, offset: 0 });
  });

  it('slices with limit and offset, in a stable order across pages', async () => {
    const all = (await page('?limit=200').expect(200)).body.users.map((u: { id: number }) => u.id);
    expect(all).toHaveLength(orgUsers);
    const pages: number[] = [];
    for (let offset = 0; offset < orgUsers; offset += 30) {
      const res = await page(`?limit=30&offset=${offset}`).expect(200);
      pages.push(...res.body.users.map((u: { id: number }) => u.id));
    }
    expect(pages).toEqual(all);
    expect(new Set(pages).size).toBe(orgUsers);
  });

  it('refuses a limit above 200, a negative offset and a non-integer', async () => {
    await page('?limit=201').expect(422);
    await page('?offset=-1').expect(422);
    await page('?limit=2.5').expect(422);
    await page('?limit=0').expect(422);
  });

  it('never counts another organization’s people', async () => {
    const res = await page('?limit=1').expect(200);
    const all = (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
    expect(all).toBeGreaterThan(orgUsers);
    expect(res.body.total).toBe(orgUsers);
  });
});
