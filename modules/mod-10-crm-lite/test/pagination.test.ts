import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { listDeals } from '../server/deals.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';

/**
 * Companies, contacts, deals, the activity log and follow-ups page with
 * ?limit=&offset= (server/paging.ts): default 50, max 200, total of every
 * matching row, ties broken by id. Pickers and a company's own lists stay whole.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
let viewer = '';
let db: Database.Database;
let app: Express;

// 120 companies named in pairs; 130 contacts named in pairs, all at company 1;
// 140 deals created at the same instant, every fourth one in "proposal";
// 110 activities, every other one an open follow-up long overdue.
beforeAll(() => {
  db = openDb(':memory:');
  const at = '2026-01-01T00:00:00.000Z';
  const company = db.prepare('INSERT INTO companies (name, created_at) VALUES (?, ?)');
  for (let i = 1; i <= 120; i += 1) company.run(`Company ${String(Math.ceil(i / 2)).padStart(3, '0')}`, at);
  const contact = db.prepare('INSERT INTO contacts (name, company_id, created_at) VALUES (?, 1, ?)');
  for (let i = 1; i <= 130; i += 1) contact.run(`Contact ${String(Math.ceil(i / 2)).padStart(3, '0')}`, at);
  const deal = db.prepare('INSERT INTO deals (title, company_id, primary_contact_id, value_cents, stage, created_at) VALUES (?, ?, ?, 1000, ?, ?)');
  for (let i = 1; i <= 140; i += 1) deal.run(`Deal ${i}`, (i % 120) + 1, i % 3 === 0 ? null : 1, i % 4 === 0 ? 'proposal' : 'lead', at);
  const activity = db.prepare("INSERT INTO activities (type, subject, contact_id, due_date, created_at) VALUES ('call', ?, 1, ?, ?)");
  for (let i = 1; i <= 110; i += 1) activity.run(`Call ${i}`, i % 2 === 0 ? '2020-01-01' : null, at);
  app = createApp({ db, auth });
  viewer = `${COOKIE_NAME}=${encodeURIComponent(openSessions(db, auth).create('v@example', 'view'))}`;
});

const get = (path: string) => request(app).get(path).set('Cookie', viewer);
const ids = (rows: { id: number }[]) => rows.map((r) => r.id);
const withQuery = (path: string, query: string) => `${path}${path.includes('?') ? '&' : '?'}${query}`;

describe.each([
  ['/api/companies', 'companies', 120],
  ['/api/contacts', 'contacts', 130],
  ['/api/deals', 'deals', 140],
  ['/api/activities', 'activities', 110],
  ['/api/followups', 'followups', 55],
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
    const res = await get(withQuery(path, 'limit=7&offset=46')).expect(200);
    expect(ids(res.body[key])).toEqual(all.slice(46, 53));
  });

  it('refuses a limit above 200 or malformed values with 422', async () => {
    for (const q of ['limit=201', 'limit=0', 'limit=-1', 'limit=2.5', 'offset=-1', 'offset=x']) {
      expect((await get(withQuery(path, q))).status, q).toBe(422);
    }
  });
});

describe('filters run before LIMIT', () => {
  it('deals count every one in the stage, with names joined in as before', async () => {
    const res = await get('/api/deals?stage=proposal&limit=5').expect(200);
    expect(res.body.total).toBe(35);
    expect(res.body.deals).toEqual(listDeals(db, { stage: 'proposal' }).slice(0, 5));
    expect(res.body.deals[0]).toMatchObject({ company_name: expect.stringMatching(/^Company /) });
  });

  it('companies and contacts count every search match', async () => {
    expect((await get('/api/companies?search=Company%2000&limit=2').expect(200)).body.total).toBe(18);
    expect((await get('/api/contacts?search=Contact%2006&limit=2').expect(200)).body.total).toBe(12);
  });

  it('follow-ups say how many are overdue across every page', async () => {
    const res = await get('/api/followups?limit=5').expect(200);
    expect(res.body).toMatchObject({ total: 55, overdue: 55 });
  });

  it('the company picker and a company page stay whole', async () => {
    expect((await get('/api/companies/options').expect(200)).body.companies).toHaveLength(120);
    expect((await get('/api/companies/1').expect(200)).body.contacts).toHaveLength(130);
  });
});
