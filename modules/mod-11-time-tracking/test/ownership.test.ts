import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';

/**
 * "Only my own time" (server/ownership.ts): below `manage`, a person records,
 * corrects and submits time for the employee whose email they signed in with,
 * and nobody else.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false };

let db: Database.Database;
let app: Express;
let anna: number;
let bob: number;
let project: number;

const as = (access: AccessLevel, actor: string) => `${COOKIE_NAME}=${openSessions(db, auth).create(actor, access)}`;
// A week the seed never touches: it writes the three weeks before the day it
// runs, so a fixed recent week turned into a seeded (submitted) one as the
// calendar caught up with it.
const WEEK = '2025-03-03';
const entry = (employeeId: number) => ({ employee_id: employeeId, project_id: project, entry_date: WEEK, minutes: 60 });

beforeEach(() => {
  db = openDb(':memory:');
  seed(db);
  const id = (email: string) => (db.prepare('SELECT id FROM employees WHERE email = ?').get(email) as { id: number }).id;
  anna = id('anna@0815software.example');
  bob = id('bob@0815software.example');
  project = (db.prepare('SELECT id FROM projects WHERE active = 1 ORDER BY id LIMIT 1').get() as { id: number }).id;
  app = createApp({ db, auth });
});

describe('an editor records only their own time', () => {
  const annaEdits = () => as('edit', 'Anna@0815software.example');

  it('knows who they are, whatever the case of the email', async () => {
    const me = await request(app).get('/api/me').set('Cookie', annaEdits()).expect(200);
    expect(me.body).toMatchObject({ access: 'edit', employee_id: anna });
  });

  it('may write their own entry and nobody else’s', async () => {
    await request(app).post('/api/entries').set('Cookie', annaEdits()).send(entry(anna)).expect(201);
    const other = await request(app).post('/api/entries').set('Cookie', annaEdits()).send(entry(bob)).expect(403);
    expect(other.body.error).toMatch(/your own time/);
  });

  it('may not change or delete someone else’s entry, nor move their own onto someone else', async () => {
    const bobs = await request(app).post('/api/entries').set('Cookie', as('manage', 'office@example')).send(entry(bob)).expect(201);
    await request(app).put(`/api/entries/${bobs.body.id}`).set('Cookie', annaEdits()).send(entry(anna)).expect(403);
    await request(app).delete(`/api/entries/${bobs.body.id}`).set('Cookie', annaEdits()).expect(403);

    const own = await request(app).post('/api/entries').set('Cookie', annaEdits()).send(entry(anna)).expect(201);
    await request(app).put(`/api/entries/${own.body.id}`).set('Cookie', annaEdits()).send(entry(bob)).expect(403);
  });

  it('submits only their own week', async () => {
    await request(app).post('/api/entries').set('Cookie', annaEdits()).send(entry(anna)).expect(201);
    await request(app).post('/api/timesheets/submit').set('Cookie', annaEdits()).send({ employee_id: bob, week_start: WEEK }).expect(403);
    await request(app).post('/api/timesheets/submit').set('Cookie', annaEdits()).send({ employee_id: anna, week_start: WEEK }).expect(200);
  });

  it('a manager does not decide their own week — someone else does', async () => {
    const annaManages = as('manage', 'anna@0815software.example');
    await request(app).post('/api/entries').set('Cookie', annaManages).send(entry(anna)).expect(201);
    await request(app).post('/api/timesheets/submit').set('Cookie', annaManages).send({ employee_id: anna, week_start: WEEK }).expect(200);
    for (const path of ['/api/timesheets/approve', '/api/timesheets/reject']) {
      const own = await request(app).post(path).set('Cookie', annaManages).send({ employee_id: anna, week_start: WEEK }).expect(403);
      expect(own.body.error).toBe('Nobody decides their own timesheet');
    }
    await request(app).post('/api/timesheets/approve').set('Cookie', as('manage', 'bob@0815software.example')).send({ employee_id: anna, week_start: WEEK }).expect(200);
  });

  it('is told, not guessed, when no employee carries their email', async () => {
    const res = await request(app).post('/api/entries').set('Cookie', as('edit', 'stranger@example')).send(entry(anna)).expect(403);
    expect(res.body.error).toMatch(/No employee record carries stranger@example/);
  });

  it('leaves people and projects to managers', async () => {
    await request(app).post('/api/employees').set('Cookie', annaEdits()).send({ name: 'New' }).expect(403);
    await request(app).post('/api/projects').set('Cookie', annaEdits()).send({ name: 'New' }).expect(403);
  });
});

describe('a manager corrects anyone’s time', () => {
  it('writes for any employee, without an employee record of their own', async () => {
    await request(app).post('/api/entries').set('Cookie', as('manage', 'office@example')).send(entry(bob)).expect(201);
  });
});

describe('below manage, a person reads only their own hours', () => {
  const paths = (id: number) => [
    `/api/day?employee_id=${id}&date=${WEEK}`,
    `/api/timesheets?employee_id=${id}`,
    `/api/timesheets/${id}/${WEEK}`,
    `/api/timer?employee_id=${id}`,
    `/api/flex/account?employee_id=${id}`,
    `/api/flex/days?employee_id=${id}&month=2025-03`,
    `/api/employees/${id}/flex-entries`,
    `/api/employees/${id}/schedules`,
    `/api/employees/${id}/entitlements`,
    `/api/leave/balance?employee_id=${id}&year=2025`,
  ];

  it('sheets, accounts and balances: the person and the office, nobody else', async () => {
    for (const level of ['view', 'edit'] as const) {
      const cookie = as(level, 'Anna@0815software.example');
      for (const path of paths(anna)) await request(app).get(path).set('Cookie', cookie).expect(200);
      for (const path of paths(bob)) {
        const no = await request(app).get(path).set('Cookie', cookie);
        expect([path, no.status, no.body.error]).toEqual([path, 403, 'You can only see your own hours']);
      }
    }
    const office = as('manage', 'office@example');
    for (const path of paths(bob)) await request(app).get(path).set('Cookie', office).expect(200);
    const bobs = (await request(app).post('/api/entries').set('Cookie', office).send(entry(bob)).expect(201)).body.id;
    await request(app).get(`/api/entries/${bobs}`).set('Cookie', as('edit', 'anna@0815software.example')).expect(403);
  });

  it('everyone at once — totals per person, exports for payroll — is the office’s', async () => {
    for (const path of ['/api/summary?from=2025-03-01&to=2025-03-31', '/api/flex/overview', '/api/export/profiles', '/api/export/timesheets.csv?profile=payroll&from=2025-03-01&to=2025-03-31', '/api/export/flex.csv?month=2025-03']) {
      const no = await request(app).get(path).set('Cookie', as('edit', 'anna@0815software.example'));
      expect([path, no.status, no.body.required]).toEqual([path, 403, 'manage']);
    }
  });

  it('a colleague’s contract hours are not in the list of names', async () => {
    db.exec("INSERT INTO work_schedules (employee_id, valid_from, weekly_minutes, work_days, actor, created_at) SELECT id, '2000-01-01', 1200, '12', 'office', '2000-01-01T00:00:00Z' FROM employees WHERE NOT EXISTS (SELECT 1 FROM work_schedules s WHERE s.employee_id = employees.id AND s.valid_from = '2000-01-01')");
    const hours = async (cookie: string) => new Map(((await request(app).get('/api/employees').set('Cookie', cookie).expect(200)).body.employees as { id: number; weekly_minutes: number | null }[]).map((e) => [e.id, e.weekly_minutes]));
    const seen = await hours(as('view', 'anna@0815software.example'));
    expect(seen.get(anna)).toBeGreaterThan(0);
    expect(seen.get(bob)).toBeNull();
    expect((await hours(as('manage', 'office@example'))).get(bob)).toBeGreaterThan(0);
    expect((await request(app).get(`/api/employees/${bob}`).set('Cookie', as('view', 'anna@0815software.example')).expect(200)).body.weekly_minutes).toBeNull();
  });
});
