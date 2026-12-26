import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import request from 'supertest';
import type { Express } from 'express';
import type { AccessLevel } from '@0815software/platform-clients';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { createDepartment, createEmployee, getEmployeeRow } from '../server/directory.js';
import { moduleSummary } from '../server/summary.js';
import type { EmployeeDetail, OrgNode } from '../shared/types.js';

/** The last working day (server/leaving.ts): what is read from it, who may set it when, who sees it. */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 24 * 365, secureCookie: false };
let db: Database.Database;
let app: Express;
let dept: number;
let boss: number;
let anna: number;
let HR: string;
const as = (access: AccessLevel, actor: string) => `${COOKIE_NAME}=${openSessions(db, auth).create(actor, access)}`;

/** The clock on the wall in Vienna. */
const now = (iso: string) => vi.setSystemTime(new Date(iso));
const person = (name: string, managerId: number | null, startDate = '2025-01-01') =>
  createEmployee(db, { name, email: `${name.toLowerCase()}@example.com`, jobTitle: 'Engineer', departmentId: dept, managerId, phone: null, location: null, startDate });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  now('2026-10-20T12:00:00+02:00');
  db = openDb(':memory:');
  app = createApp({ db, auth });
  dept = createDepartment(db, { name: 'Engineering', code: 'ENG', parentId: null });
  boss = person('Boss', null);
  anna = person('Anna', boss);
  HR = as('manage', 'hr@example.com');
});
afterEach(() => vi.useRealTimers());

const offboard = (id: number, last_day?: string) => request(app).post(`/api/employees/${id}/offboard`).set('Cookie', HR).send({ last_day });
const correct = (id: number, last_day: unknown) => request(app).put(`/api/employees/${id}/last-day`).set('Cookie', HR).send({ last_day });
const reactivate = (id: number) => request(app).post(`/api/employees/${id}/reactivate`).set('Cookie', HR);
const detail = async (id: number, cookie = HR) => (await request(app).get(`/api/employees/${id}`).set('Cookie', cookie).expect(200)).body as EmployeeDetail;
const roots = async () => (await request(app).get('/api/orgchart').set('Cookie', HR).expect(200)).body.roots as OrgNode[];
const headcount = () => moduleSummary(db).tiles.find((t) => t.key === 'headcount')!.value;

describe('whether somebody works here is read from their last day', () => {
  it('active up to and including it, offboarded from the next day in the office — with nothing running at midnight', async () => {
    const { body } = await offboard(anna, '2026-10-31').expect(200);
    expect(body).toMatchObject({ status: 'active', last_day: '2026-10-31' });
    // 22:30 UTC on the last day is 23:30 in Vienna (winter time): still there.
    now('2026-10-31T22:30:00Z');
    expect((await detail(anna)).status).toBe('active');
    expect((await roots())[0]!.reports.map((r) => r.id)).toEqual([anna]);
    expect(headcount()).toBe('2');
    // Half past midnight there, and still the 31st in UTC.
    now('2026-10-31T23:30:00Z');
    expect((await detail(anna)).status).toBe('offboarded');
    expect((await roots())[0]!.reports).toEqual([]);
    expect(headcount()).toBe('1');
    const gone = await request(app).get('/api/employees?status=offboarded').set('Cookie', HR).expect(200);
    expect(gone.body.employees.map((e: { id: number }) => e.id)).toEqual([anna]);
    expect((await request(app).get('/api/employees?status=active').set('Cookie', HR)).body.total).toBe(1);
  });

  it('takes today when no day is given, and no day that is none or before the first', async () => {
    expect((await offboard(anna).expect(200)).body).toMatchObject({ status: 'active', last_day: '2026-10-20' });
    for (const bad of ['2026-02-30', 'soon', 5, null, undefined]) expect((await correct(anna, bad).expect(422)).body.details[0].field).toBe('last_day');
    expect((await correct(anna, '2024-12-31').expect(422)).body.details[0].message).toContain('2025-01-01');
    // Except for somebody who was to start later and never came.
    const never = person('Never', null, '2026-12-01');
    expect((await offboard(never, '2026-10-19').expect(200)).body.status).toBe('offboarded');
  });

  it('erases nobody before it has passed, and lets them keep their own record until then', async () => {
    await offboard(anna, '2026-10-31').expect(200);
    const manage = as('manage', 'hr@example.com');
    const own = as('view', 'anna@example.com');
    expect((await request(app).post(`/api/employees/${anna}/erase`).set('Cookie', manage).expect(409)).body.error).toContain('2026-10-31');
    await request(app).put('/api/me/profile').set('Cookie', own).send({ phone: '+43 1 5' }).expect(200);
    now('2026-11-01T12:00:00+01:00');
    await request(app).put('/api/me/profile').set('Cookie', own).send({ phone: '+43 1 6' }).expect(409);
    const { body } = await request(app).post(`/api/employees/${anna}/erase`).set('Cookie', manage).expect(200);
    expect(body).toMatchObject({ status: 'offboarded', last_day: '2026-10-31' });
    await correct(anna, '2026-10-30').expect(409);
    await reactivate(anna).expect(409);
  });
});

describe('who sets the last day', () => {
  it('those who manage: whoever maintains records sees it and what became of it, and changes nothing', async () => {
    await offboard(anna, '2026-10-31').expect(200);
    const clerk = as('edit', 'clerk@example.com');
    expect(await detail(anna, clerk)).toMatchObject({ last_day: '2026-10-31', leaving: { history: [{ actor: 'hr@example.com' }] } });
    const base = `/api/employees/${anna}`;
    for (const change of [
      request(app).post(`${base}/offboard`).send({}),
      request(app).put(`${base}/last-day`).send({ last_day: '2026-11-30' }),
      request(app).post(`${base}/reactivate`),
      request(app).post(`${base}/last-day/tell`),
    ]) {
      expect((await change.set('Cookie', clerk).expect(403)).body).toMatchObject({ required: 'manage', access: 'edit' });
    }
    expect((await detail(anna)).last_day).toBe('2026-10-31');
  });
});

describe('a manager who leaves', () => {
  it('hands over first when it is today or past — but may still have reports when notice is only given', async () => {
    expect((await offboard(boss, '2026-10-20').expect(409)).body.error).toContain('reassign');
    expect((await offboard(boss, '2026-10-19').expect(409)).body.error).toContain('reassign');
    await offboard(boss, '2026-12-31').expect(200);
    expect((await correct(boss, '2026-10-20').expect(409)).body.error).toContain('reassign');
  });

  it('leaves whoever was not handed over at the top of the chart, saying so, and their records editable', async () => {
    await offboard(boss, '2026-10-31').expect(200);
    now('2026-11-02T12:00:00+01:00');
    expect(await roots()).toMatchObject([{ id: anna, manager_left: 'Boss' }]);
    expect(moduleSummary(db).tiles.find((t) => t.key === 'no_manager')!.value).toBe('1');
    const row = await detail(anna);
    expect(row).toMatchObject({ manager_name: 'Boss', manager_status: 'offboarded' });
    // The screen sends the whole record back, the manager who left with it.
    const values = { name: 'Anna', email: 'anna@example.com', job_title: 'Lead', department_id: dept, manager_id: boss, start_date: '2025-01-01' };
    const save = (id: number, over: object) => request(app).put(`/api/employees/${id}`).set('Cookie', HR).send({ ...values, ...over });
    await save(anna, {}).expect(200);
    // Nobody is given to them anew.
    const carl = person('Carl', null);
    expect((await save(carl, { name: 'Carl', email: 'carl@example.com' }).expect(422)).body.details[0].field).toBe('manager_id');
  });
});

describe('correcting the day and taking it back', () => {
  it('writes down each day, what it was before, and who', async () => {
    await correct(anna, '2026-10-31').expect(409);
    await offboard(anna, '2026-10-31').expect(200);
    await offboard(anna, '2026-11-30').expect(409);
    HR = as('manage', 'second@example.com');
    await correct(anna, '2026-11-30').expect(200);
    await correct(anna, '2026-11-30').expect(200);
    const { body } = await reactivate(anna).expect(200);
    await reactivate(anna).expect(409);
    expect(body).toMatchObject({ status: 'active', last_day: null, manager_id: boss });
    expect(body.leaving.history).toMatchObject([
      { previous: '2026-11-30', last_day: null, actor: 'second@example.com' },
      { previous: '2026-10-31', last_day: '2026-11-30', actor: 'second@example.com' },
      { previous: null, last_day: '2026-10-31', actor: 'hr@example.com' },
    ]);
    expect(() => db.prepare("UPDATE employment_events SET last_day = '2020-01-01'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM employment_events').run()).toThrow(/append-only/);
  });

  it('brings somebody back when the day is moved ahead, and refuses a start after it', async () => {
    await offboard(anna, '2026-10-01').expect(200);
    expect((await correct(anna, '2026-12-31').expect(200)).body.status).toBe('active');
    const values = { name: 'Anna', email: 'anna@example.com', job_title: 'Lead', department_id: dept, manager_id: boss, start_date: '2027-01-01' };
    const { body } = await request(app).put(`/api/employees/${anna}`).set('Cookie', HR).send(values).expect(422);
    expect(body.details[0].field).toBe('start_date');
  });
});

describe('who sees a day that is still ahead', () => {
  it('HR and the person — for colleagues it is not there until it has passed', async () => {
    await offboard(anna, '2026-10-31').expect(200);
    const colleague = as('view', 'boss@example.com');
    const seen = async (cookie: string) => {
      const list = (await request(app).get('/api/employees').set('Cookie', cookie).expect(200)).body.employees as { id: number; last_day: string | null }[];
      const one = await detail(anna, cookie);
      return [list.find((e) => e.id === anna)!.last_day, one.last_day, one.leaving !== undefined];
    };
    expect(await seen(HR)).toEqual(['2026-10-31', '2026-10-31', true]);
    expect(await seen(as('view', 'Anna@Example.com'))).toEqual(['2026-10-31', '2026-10-31', false]);
    expect(await seen(colleague)).toEqual([null, null, false]);
    now('2026-11-01T12:00:00+01:00');
    expect(await seen(colleague)).toEqual(['2026-10-31', '2026-10-31', false]);
  });
});

describe('a database from before there was a last day', () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'leaving-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('gets it from the moment somebody was offboarded, and keeps everything else', () => {
    const old = new Database(join(dir, 'data.db'));
    old.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, code TEXT NOT NULL UNIQUE, parent_id INTEGER REFERENCES departments(id), created_at TEXT NOT NULL);
      CREATE TABLE employees (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE, job_title TEXT NOT NULL,
        department_id INTEGER NOT NULL REFERENCES departments(id), manager_id INTEGER REFERENCES employees(id), phone TEXT, location TEXT, start_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'offboarded')), offboarded_at TEXT, created_at TEXT NOT NULL,
        CHECK (manager_id IS NULL OR manager_id <> id), CHECK ((status = 'offboarded') = (offboarded_at IS NOT NULL)));
      CREATE INDEX idx_employees_manager ON employees (manager_id);
      CREATE TABLE employee_private (employee_id INTEGER PRIMARY KEY REFERENCES employees(id), private_phone TEXT, address TEXT, emergency_name TEXT, emergency_relation TEXT, emergency_phone TEXT, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL);
      INSERT INTO departments VALUES (1, 'Ops', 'OPS', NULL, '2020');
      INSERT INTO employees VALUES (4, 'Boss', 'boss@x.example', 'Boss', 1, NULL, '1', 'Rust', '2020-01-01', 'active', NULL, '2020');
      -- Half past midnight in Vienna, on the 1st.
      INSERT INTO employees VALUES (9, 'Gone', 'gone@x.example', 'Clerk', 1, 4, NULL, NULL, '2021-01-01', 'offboarded', '2025-11-30T23:30:00Z', '2021');
      INSERT INTO employee_private VALUES (9, '5', NULL, NULL, NULL, NULL, '2021', 'hr');
    `);
    old.close();
    for (let start = 0; start < 2; start += 1) {
      const upgraded = openDb(join(dir, 'data.db'));
      expect(getEmployeeRow(upgraded, 4)).toMatchObject({ status: 'active', last_day: null, phone: '1', direct_reports: 0 });
      expect(getEmployeeRow(upgraded, 9)).toMatchObject({ status: 'offboarded', last_day: '2025-12-01', manager_id: 4 });
      expect(upgraded.prepare('SELECT employee_id, previous, last_day, actor, at FROM employment_events').all()).toEqual([
        { employee_id: 9, previous: null, last_day: '2025-12-01', actor: '(not recorded)', at: '2025-11-30T23:30:00Z' },
      ]);
      expect(upgraded.prepare('SELECT private_phone FROM employee_private').pluck().all()).toEqual(['5']);
      upgraded.close();
    }
  });
});
