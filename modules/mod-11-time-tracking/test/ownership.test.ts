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
      expect(own.body.error).toMatch(/^Nobody decides their own timesheet/);
    }
    await request(app).post('/api/timesheets/approve').set('Cookie', as('manage', 'bob@0815software.example')).send({ employee_id: anna, week_start: WEEK }).expect(200);
  });

  it('a manager gives themselves neither leave days, flexitime nor other contract hours', async () => {
    const annaManages = as('manage', 'anna@0815software.example');
    const bobManages = as('manage', 'bob@0815software.example');
    const writes: [string, Record<string, unknown>][] = [
      [`/api/employees/${anna}/entitlements`, { year: 2026, kind: 'adjustment', days: 5 }],
      [`/api/employees/${anna}/flex-entries`, { kind: 'adjustment', minutes: 600, effective_date: '2026-05-04', note: 'x' }],
      [`/api/employees/${anna}/schedules`, { valid_from: '2026-05-04', weekly_minutes: 600, work_days: '12' }],
    ];
    for (const [path, body] of writes) {
      const own = await request(app).post(path).set('Cookie', annaManages).send(body).expect(403);
      expect(own.body.error).toMatch(/^Nobody (books|sets) their own/);
      const other = await request(app).post(path).set('Cookie', bobManages).send(body);
      expect(other.status, `${path}: ${JSON.stringify(other.body)}`).toBe(201);
    }
  });

  it('nobody shakes off their own record by changing its address', async () => {
    const annaManages = as('manage', 'ANNA@0815software.example');
    const put = (cookie: string, email: string | null) => request(app).put(`/api/employees/${anna}`).set('Cookie', cookie).send({ name: 'Anna Berger', email });
    await put(annaManages, null).expect(403);
    await put(annaManages, 'other@example.com').expect(403);
    await put(annaManages, 'anna@0815software.example').expect(200); // the name is hers to correct
    // Nor is an address given to two people: the second would see the first one's hours.
    await put(as('manage', 'admin'), 'bob@0815software.example').expect(422);
    await put(as('manage', 'admin'), 'anna.b@example.com').expect(200);
  });

  it('a submitted week is locked until it is withdrawn, and every change says who made it', async () => {
    const editor = annaEdits();
    const id = (await request(app).post('/api/entries').set('Cookie', editor).send(entry(anna)).expect(201)).body.id as number;
    await request(app).post('/api/timesheets/submit').set('Cookie', editor).send({ employee_id: anna, week_start: WEEK }).expect(200);
    for (const cookie of [editor, as('manage', 'bob@0815software.example')]) {
      await request(app).put(`/api/entries/${id}`).set('Cookie', cookie).send({ ...entry(anna), minutes: 1 }).expect(409);
      await request(app).delete(`/api/entries/${id}`).set('Cookie', cookie).expect(409);
      await request(app).post('/api/entries').set('Cookie', cookie).send(entry(anna)).expect(409);
    }
    const back = await request(app).post('/api/timesheets/withdraw').set('Cookie', editor).send({ employee_id: anna, week_start: WEEK }).expect(200);
    expect(back.body.status).toBe('draft');
    expect(back.body.events.find((e: { action: string }) => e.action === 'withdraw')).toMatchObject({ action: 'withdraw', actor: 'Anna@0815software.example' });
    await request(app).put(`/api/entries/${id}`).set('Cookie', as('manage', 'bob@0815software.example')).send({ ...entry(anna), minutes: 17 }).expect(200);
    await request(app).delete(`/api/entries/${id}`).set('Cookie', editor).expect(200);
    const { changes } = (await request(app).get(`/api/entries/${id}/changes`).set('Cookie', editor).expect(200)).body;
    expect(changes.map((c: { action: string; actor: string }) => [c.action, c.actor])).toEqual([
      ['create', 'Anna@0815software.example'],
      ['update', 'bob@0815software.example'],
      ['delete', 'Anna@0815software.example'],
    ]);
    expect(changes[1].after.minutes).toBe(17);
    expect(changes[2]).toMatchObject({ before: { minutes: 17 }, after: null });
    // A colleague at `edit` does not read them.
    await request(app).get(`/api/entries/${id}/changes`).set('Cookie', as('edit', 'bob@0815software.example')).expect(403);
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
