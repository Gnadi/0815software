import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { exportRange } from '../server/csv.js';
import { openDb } from '../server/db.js';
import { getProfile } from '../server/export-profiles.js';
import type { Project, TimesheetDetail } from '../shared/types.js';

/** A changed hourly rate holds from a day on; what was worked before keeps its price. */
const auth = { username: 'admin', password: 'test-password', secret: 's'.repeat(32), ttlHours: 12, secureCookie: false };

let db: Database.Database;
let app: Express;
let cookie: string;
let employee: number;
let project: number;

const post = (path: string, body: object = {}) => request(app).post(path).set('Cookie', cookie).send(body);
const put = (body: object) => request(app).put(`/api/projects/${project}`).set('Cookie', cookie).send({ name: 'Website', ...body });
const week = async (date: string) => (await request(app).get(`/api/timesheets/${employee}/${date}`).set('Cookie', cookie).expect(200)).body as TimesheetDetail;
const book = (entry_date: string, minutes = 60) => post('/api/entries', { employee_id: employee, project_id: project, entry_date, minutes, billable: true }).expect(201);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-10T10:00:00Z') });
  db = openDb(':memory:');
  app = createApp({ db, auth });
  cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' })).headers['set-cookie']![0]!.split(';')[0]!;
  employee = (await post('/api/employees', { name: 'Anna' })).body.id;
  project = (await post('/api/projects', { name: 'Website', rate_cents: 9_000 })).body.id;
});
afterEach(() => vi.useRealTimers());

describe('a changed hourly rate', () => {
  it('leaves an approved week and its exports at the price they had', async () => {
    await book('2026-06-02');
    await post(`/api/timesheets/submit`, { employee_id: employee, week_start: '2026-06-01' }).expect(200);
    await post(`/api/timesheets/approve`, { employee_id: employee, week_start: '2026-06-01' }).expect(200);
    const profile = getProfile('BILLING')!;
    const before = exportRange(db, profile, '2026-06-01', '2026-06-07');

    const changed = (await put({ rate_cents: 12_000 }).expect(200)).body as Project;
    expect(changed.rate_cents).toBe(12_000);
    expect(changed.rates).toEqual([
      { valid_from: null, rate_cents: 9_000, actor: null },
      { valid_from: '2026-06-10', rate_cents: 12_000, actor: 'admin' },
    ]);
    expect(exportRange(db, profile, '2026-06-01', '2026-06-07')).toBe(before);
    expect((await week('2026-06-02')).billable_cents).toBe(9_000);

    // From its day on the new one holds, also for what is entered later for an earlier day.
    await book('2026-06-10');
    await book('2026-06-09');
    const now = await week('2026-06-10');
    expect(now.entries.map((e) => [e.entry_date, e.rate_cents, e.billable_cents])).toEqual([
      ['2026-06-09', 9_000, 9_000],
      ['2026-06-10', 12_000, 12_000],
    ]);
  });

  it('gives each rate its own line in a project export, so hours × rate is the amount', async () => {
    await book('2026-06-09', 90);
    await put({ rate_cents: 12_000 }).expect(200);
    await book('2026-06-10', 60);
    const rows = exportRange(db, getProfile('BILLING')!, '2026-06-01', '2026-06-30').trim().split('\r\n').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('135.00');
    expect(rows[1]).toContain('120.00');
  });

  it('can be named ahead or corrected for the same day', async () => {
    await book('2026-06-02');
    await put({ rate_cents: 12_000, rate_valid_from: '2026-07-01' }).expect(200);
    let p = (await request(app).get(`/api/projects/${project}`).set('Cookie', cookie)).body as Project;
    expect(p.rate_cents).toBe(9_000); // not yet
    await put({ rate_cents: 11_000, rate_valid_from: '2026-07-01' }).expect(200);
    vi.setSystemTime(new Date('2026-07-01T10:00:00Z'));
    cookie = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-password' })).headers['set-cookie']![0]!.split(';')[0]!;
    p = (await request(app).get(`/api/projects/${project}`).set('Cookie', cookie)).body as Project;
    expect(p.rate_cents).toBe(11_000);
    expect(p.rates).toHaveLength(3); // the correction is on record too
    expect((await put({ rate_cents: 1, rate_valid_from: '2026-02-30' })).status).toBe(422);
  });

  it('is simply the rate while nothing is booked, and an edit without a rate keeps it', async () => {
    const p = (await put({ rate_cents: 8_000 }).expect(200)).body as Project;
    expect(p.rates).toEqual([{ valid_from: null, rate_cents: 8_000, actor: null }]);
    expect(((await put({ active: false }).expect(200)).body as Project).rate_cents).toBe(8_000);
  });
});
