import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { rewriteHistory } from './rewrite-history.js';
import { seed } from '../server/seed.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { getEmployee, getProject, listEmployees, listProjects } from '../server/tracking.js';
import { portfolio, progress } from '../server/planning.js';

/**
 * Leave requests, trips, drives, receipts and claims page with
 * ?limit=&offset= (server/paging.ts): default 50, max 200, total of every
 * matching row, ties broken by id. A page is priced in bulk, and must come
 * out exactly as each row does on its own; so must the whole lists that were
 * bulk-loaded instead of paged (projects, employees, portfolio).
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const as = (access: AccessLevel, actor: string) => `${COOKIE_NAME}=${openSessions(db, auth).create(actor, access)}`;
let ANNA = '';
let BOB = '';
let BOSS = '';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('a photographed receipt')]);
let db: Database.Database;
let app: Express;
let anna: number;

beforeAll(async () => {
  db = openDb(':memory:');
  seed(db);
  rewriteHistory(db, () => db.exec(
    'DELETE FROM leave_events; DELETE FROM leave_requests; DELETE FROM expense_claim_events; DELETE FROM expense_claim_items; DELETE FROM expense_claims; DELETE FROM expense_files; DELETE FROM expense_receipts; DELETE FROM expense_mileage; DELETE FROM expense_trips;',
  ));
  const id = (email: string) => (db.prepare('SELECT id FROM employees WHERE email = ?').get(email) as { id: number }).id;
  anna = id('anna@0815software.example');
  const bob = id('bob@0815software.example');
  // 120 absences on the same start date (the tie the id breaks): Anna's
  // every other one sick, a third of all still requested.
  const leave = db.prepare(
    `INSERT INTO leave_requests (employee_id, type, start_date, end_date, half_day, note, status, created_by, created_at)
     VALUES (?, ?, '2026-03-02', '2026-03-06', 0, 'private', ?, 'x', '2026-01-01T00:00:00.000Z')`,
  );
  for (let i = 1; i <= 120; i += 1) leave.run(i % 4 === 0 ? bob : anna, i % 2 ? 'sick' : 'vacation', i % 3 === 0 ? 'requested' : 'approved');
  app = createApp({ db, auth });
  ANNA = as('edit', 'anna@0815software.example');
  BOB = as('edit', 'bob@0815software.example');
  BOSS = as('manage', 'david@0815software.example');
  // 70 receipts of Anna's; 12 of them claimed in 4 claims.
  const receipts: number[] = [];
  for (let i = 1; i <= 70; i += 1) {
    const r = await request(app)
      .post('/api/expenses/receipts')
      .set('Cookie', ANNA)
      .send({ merchant: `Shop ${i}`, category: 'parking', receipt_date: '2026-10-05', gross_cents: 100 * i, vat_lines: [{ rate_bp: 2000, gross_cents: 100 * i }] });
    if (r.status !== 201) throw new Error(JSON.stringify(r.body));
    receipts.push(r.body.id);
    // The ones to be claimed carry their picture; the rest are left without.
    if (i <= 12) await request(app).put(`/api/expenses/receipts/${r.body.id}/file`).set('Cookie', ANNA).set('Content-Type', 'application/octet-stream').send(JPEG).expect(200);
  }
  for (let c = 0; c < 4; c += 1) {
    await request(app).post('/api/expenses/claims').set('Cookie', ANNA).send({ trip_ids: [], mileage_ids: [], receipt_ids: receipts.slice(c * 3, c * 3 + 3) }).expect(201);
  }
});

const get = (cookie: string, path: string) => request(app).get(path).set('Cookie', cookie);
const ids = (rows: { id: number }[]) => rows.map((r) => r.id);
const withQuery = (path: string, query: string) => `${path}${path.includes('?') ? '&' : '?'}${query}`;

describe.each([
  ['/api/leave/requests', 'requests', 120],
  ['/api/expenses/receipts', 'receipts', 70],
])('%s pages', (path, key, total) => {
  it('returns 50 by default with the total of every row', async () => {
    const res = await get(BOSS, path).expect(200);
    expect(res.body[key]).toHaveLength(50);
    expect(res.body).toMatchObject({ total, limit: 50, offset: 0 });
  });

  it('slices by limit and offset, in a stable order across pages', async () => {
    const all: number[] = [];
    for (let offset = 0; offset < total; offset += 50) all.push(...ids((await get(BOSS, withQuery(path, `offset=${offset}`))).body[key]));
    expect(all).toHaveLength(total);
    expect(new Set(all).size).toBe(total);
    const res = await get(BOSS, withQuery(path, 'limit=9&offset=44')).expect(200);
    expect(ids(res.body[key])).toEqual(all.slice(44, 53));
  });

  it('refuses a limit above 200 or malformed values with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=-1', 'limit=1.5', 'offset=-1', 'offset=x']) {
      expect((await get(BOSS, withQuery(path, q))).status, q).toBe(422);
    }
  });
});

describe('filters run before LIMIT', () => {
  it('"to decide" counts every requested absence the viewer may decide', async () => {
    expect((await get(BOSS, '/api/leave/requests?to_decide=1&limit=5').expect(200)).body.total).toBe(40);
    // An editor decides nothing, whatever is waiting.
    expect((await get(BOB, '/api/leave/requests?to_decide=1').expect(200)).body.total).toBe(0);
  });

  it('"open" counts only the items no claim holds', async () => {
    const res = await get(ANNA, '/api/expenses/receipts?open=1&limit=5').expect(200);
    expect(res.body.total).toBe(58);
    expect(res.body.receipts.every((r: { locked: boolean }) => !r.locked)).toBe(true);
  });

  it('claims page too, and "to decide" is never one\'s own', async () => {
    expect((await get(BOSS, '/api/expenses/claims?limit=2').expect(200)).body).toMatchObject({ total: 4, limit: 2 });
    expect((await get(BOSS, '/api/expenses/claims?to_decide=1').expect(200)).body.total).toBe(4);
    expect((await get(ANNA, '/api/expenses/claims?to_decide=1').expect(200)).body.total).toBe(0);
  });
});

describe('a page priced in bulk is each row priced on its own', () => {
  it('leave requests, masked the same for a colleague', async () => {
    for (const viewer of [BOB, BOSS, ANNA]) {
      const page = (await get(viewer, `/api/leave/requests?employee_id=${anna}&limit=10`).expect(200)).body.requests as { id: number }[];
      for (const r of page) expect(r).toEqual((await get(viewer, `/api/leave/requests/${r.id}`).expect(200)).body.request);
    }
  });

  it('receipts, locked or not', async () => {
    const page = (await get(ANNA, '/api/expenses/receipts?limit=200').expect(200)).body.receipts as { id: number }[];
    for (const r of page.slice(-15)) expect(r).toEqual((await get(ANNA, `/api/expenses/receipts/${r.id}`).expect(200)).body);
  });

  it('claims, with the totals of their items', async () => {
    const page = (await get(BOSS, '/api/expenses/claims').expect(200)).body.claims as { id: number }[];
    for (const c of page) expect(c).toEqual((await get(BOSS, `/api/expenses/claims/${c.id}`).expect(200)).body.claim);
  });

  it('projects, employees and the portfolio, read whole in bulk', () => {
    for (const p of listProjects(db)) expect(p).toEqual(getProject(db, p.id));
    for (const e of listEmployees(db)) expect(e).toEqual(getEmployee(db, e.id));
    for (const p of portfolio(db, true)) expect(p).toEqual(progress(db, p.project_id));
  });
});
