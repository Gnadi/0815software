import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';

/**
 * The reports list and the run history page with ?limit=&offset=
 * (server/paging.ts): default 50, max 200, total of every matching row, ties
 * broken by id. Run history used to stop silently at the newest 200.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
let viewer = '';
let app: Express;

// 120 reports, named in pairs (the tie the id breaks), every fourth one about
// revenue; 260 runs, every other one of report 1.
beforeAll(() => {
  const db = openDb(':memory:');
  const report = db.prepare(
    "INSERT INTO reports (name, description, sql, created_at, updated_at) VALUES (?, ?, 'SELECT 1', '2026-01-01', '2026-01-01')",
  );
  for (let i = 1; i <= 120; i += 1) report.run(`Report ${String(Math.ceil(i / 2)).padStart(3, '0')}`, i % 4 === 0 ? 'Revenue by month' : null);
  const run = db.prepare(
    "INSERT INTO runs (report_id, trigger, status, started_at, finished_at, row_count) VALUES (?, 'manual', 'ok', '2026-02-01', '2026-02-01', 1)",
  );
  for (let i = 1; i <= 260; i += 1) run.run(i % 2 === 0 ? 1 : 2);
  app = createApp({ db, sourceDb: new Database(':memory:'), auth, exportsDir: '/nonexistent' });
  viewer = `${COOKIE_NAME}=${openSessions(db, auth).create('v@example', 'view')}`;
});

const get = (path: string) => request(app).get(path).set('Cookie', viewer);
const ids = (rows: { id: number }[]) => rows.map((r) => r.id);
const withQuery = (path: string, query: string) => `${path}${path.includes('?') ? '&' : '?'}${query}`;

describe.each([
  ['/api/reports', 'reports', 120],
  ['/api/runs', 'runs', 260],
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
    const res = await get(withQuery(path, 'limit=8&offset=45')).expect(200);
    expect(ids(res.body[key])).toEqual(all.slice(45, 53));
  });

  it('refuses a limit above 200 or malformed values with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=-1', 'limit=0.5', 'offset=-1', 'offset=x']) {
      expect((await get(withQuery(path, q))).status, q).toBe(422);
    }
  });
});

describe('filters run before LIMIT', () => {
  it('the report search counts every match', async () => {
    const res = await get('/api/reports?search=revenue&limit=3').expect(200);
    expect(res.body.total).toBe(30);
    expect(res.body.reports).toHaveLength(3);
  });

  it('run history for one report counts all its runs, past the old cap of 200', async () => {
    const res = await get('/api/runs?report_id=1&limit=200&offset=100').expect(200);
    expect(res.body.total).toBe(130);
    expect(res.body.runs).toHaveLength(30);
    expect(res.body.runs.every((r: { report_id: number }) => r.report_id === 1)).toBe(true);
  });
});
