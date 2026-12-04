import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { applicationDetail } from '../server/applications.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';

/**
 * Programmes and applications page with ?limit=&offset= (server/paging.ts):
 * default 50, max 200, total of every matching row, ties broken by id; an
 * application row read in one statement equals the one built on its own.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
let viewer = '';
let db: Database.Database;
let app: Express;

// 60 programmes named in pairs, every third one closed; 130 draft
// applications created at the same instant, spread over three programmes,
// each with its 'created' event and every fifth one with a later event.
beforeAll(() => {
  db = openDb(':memory:');
  const at = '2026-01-01T00:00:00.000Z';
  const program = db.prepare(
    "INSERT INTO programs (name, funding_body, category, funding_rate, max_grant_cents, status, created_at) VALUES (?, 'FFG', ?, 50, 10000000, ?, ?)",
  );
  for (let i = 1; i <= 60; i += 1) program.run(`Programme ${String(Math.ceil(i / 2)).padStart(2, '0')}`, 'research', i % 3 === 0 ? 'closed' : 'open', at);
  const application = db.prepare(
    "INSERT INTO applications (ref, program_id, title, eligible_costs_cents, requested_amount_cents, created_at) VALUES (?, ?, ?, 100000, 40000, ?)",
  );
  const event = db.prepare("INSERT INTO application_events (application_id, type, to_status, actor, created_at) VALUES (?, ?, 'draft', 'a@example', ?)");
  for (let i = 1; i <= 130; i += 1) {
    const id = Number(application.run(`FA-${i}`, (i % 3) + 1, `Project ${i}`, at).lastInsertRowid);
    event.run(id, 'created', at);
    if (i % 5 === 0) event.run(id, 'status_change', '2026-02-01T00:00:00.000Z');
  }
  app = createApp({ db, auth });
  viewer = `${COOKIE_NAME}=${encodeURIComponent(openSessions(db, auth).create('v@example', 'view'))}`;
});

const get = (path: string) => request(app).get(path).set('Cookie', viewer);
const ids = (rows: { id: number }[]) => rows.map((r) => r.id);
const withQuery = (path: string, query: string) => `${path}${path.includes('?') ? '&' : '?'}${query}`;

describe.each([
  ['/api/programs', 'programs', 60],
  ['/api/applications', 'applications', 130],
])('%s pages', (path, key, total) => {
  it('returns 50 by default with the total of every row', async () => {
    const res = await get(path).expect(200);
    expect(res.body[key]).toHaveLength(50);
    expect(res.body).toMatchObject({ total, limit: 50, offset: 0 });
  });

  it('slices by limit and offset, in a stable order across pages', async () => {
    const all: number[] = [];
    for (let offset = 0; offset < total; offset += 50) all.push(...ids((await get(withQuery(path, `offset=${offset}`))).body[key]));
    expect(all).toHaveLength(total);
    expect(new Set(all).size).toBe(total);
    const res = await get(withQuery(path, 'limit=7&offset=45')).expect(200);
    expect(ids(res.body[key])).toEqual(all.slice(45, 52));
  });

  it('refuses a limit above 200 or malformed values with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=-1', 'limit=1.5', 'offset=-1', 'offset=x']) {
      expect((await get(withQuery(path, q))).status, q).toBe(422);
    }
  });
});

describe('filters run before LIMIT', () => {
  it('programmes count every closed one; applications every one of a programme', async () => {
    expect((await get('/api/programs?status=closed&limit=3').expect(200)).body.total).toBe(20);
    expect((await get('/api/applications?program_id=2&limit=3').expect(200)).body.total).toBe(44);
  });

  it('the application form offers every open programme, whole', async () => {
    expect((await get('/api/programs/options').expect(200)).body.programs).toHaveLength(40);
  });

  it('a row read in one statement is the row built on its own', async () => {
    const page = (await get('/api/applications?limit=20').expect(200)).body.applications as Record<string, unknown>[];
    for (const row of page) {
      const detail = applicationDetail(db, row.id as number, Date.now()) as unknown as Record<string, unknown>;
      expect(row).toEqual(Object.fromEntries(Object.keys(row).map((k) => [k, detail[k]])));
    }
    expect(page.find((r) => r.id === 125)).toMatchObject({ updated_at: '2026-02-01T00:00:00.000Z', disbursed_cents: 0 });
  });
});
