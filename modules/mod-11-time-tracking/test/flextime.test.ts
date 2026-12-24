import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { rewriteHistory } from './rewrite-history.js';
import { seed } from '../server/seed.js';
import { accountsOverCap, flexAccount, flexBalance, flexDays, flexMonthCsv, flexOverview } from '../server/flextime.js';
import { addSchedule, dailyTarget, listSchedules } from '../server/schedules.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import type { FlexDay, WorkSchedule } from '../shared/types.js';

/**
 * Flexitime and overtime (server/flextime.ts): the balance is derived from the
 * time recorded against each day's target; absences cover the target, comp
 * time does not; overtime is the balance above the cap; only the office books
 * what the days cannot say.
 *
 * Fixed dates in 2030, which the seed never touches: 4–8 and 11–15 March hold
 * no holiday in Austria; Easter Monday is 22 April 2030.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false };
let db: Database.Database;
let app: Express;
let anna: number;
let project: number;

const as = (access: AccessLevel, actor: string) => `${COOKIE_NAME}=${openSessions(db, auth).create(actor, access)}`;
let ANNA = '';
let BOB = '';
let ADMIN = '';

const schedule = (values: Record<string, unknown>, employeeId = anna) =>
  request(app).post(`/api/employees/${employeeId}/schedules`).set('Cookie', ADMIN).send(values);
const work = (date: string, minutes: number) =>
  request(app).post('/api/entries').set('Cookie', ADMIN).send({ employee_id: anna, project_id: project, entry_date: date, minutes }).expect(201);
const book = (values: Record<string, unknown>, cookie = ADMIN) => request(app).post(`/api/employees/${anna}/flex-entries`).set('Cookie', cookie).send(values);
const account = async (asOf: string, cookie = ADMIN) =>
  (await request(app).get(`/api/flex/account?employee_id=${anna}&as_of=${asOf}`).set('Cookie', cookie).expect(200)).body;
const days = async (month: string, cookie = ADMIN): Promise<FlexDay[]> =>
  (await request(app).get(`/api/flex/days?employee_id=${anna}&month=${month}`).set('Cookie', cookie).expect(200)).body.days;
const leave = async (values: Record<string, unknown>) => {
  const created = (await request(app).post('/api/leave/requests').set('Cookie', ADMIN).send({ employee_id: anna, ...values }).expect(201)).body;
  if (created.status === 'requested') await request(app).post(`/api/leave/requests/${created.id}/approve`).set('Cookie', ADMIN).send({}).expect(200);
};

beforeEach(async () => {
  db = openDb(':memory:');
  seed(db);
  rewriteHistory(db, () => db.exec('DELETE FROM leave_events; DELETE FROM leave_requests; DELETE FROM leave_entitlements; DELETE FROM flex_entries; DELETE FROM work_schedules;'));
  anna = (db.prepare("SELECT id FROM employees WHERE email = 'anna@0815software.example'").get() as { id: number }).id;
  project = (db.prepare('SELECT id FROM projects ORDER BY id LIMIT 1').get() as { id: number }).id;
  app = createApp({ db, auth });
  ANNA = as('edit', 'anna@0815software.example');
  BOB = as('edit', 'bob@0815software.example');
  ADMIN = as('manage', 'admin');
  // 40 h, Monday to Friday, from Monday 4 March 2030.
  await schedule({ valid_from: '2030-03-04', weekly_minutes: 2400, work_days: '12345' }).expect(201);
});

describe('the daily target', () => {
  const s = (weekly: number, workDays: string): WorkSchedule => ({
    id: 1, employee_id: 1, valid_from: '2030-01-01', weekly_minutes: weekly, work_days: workDays, note: null, actor: 'a', created_at: '',
  });

  it('spreads the week over the work days, and the week adds up exactly', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((d) => dailyTarget(s(2310, '12345'), d))).toEqual([462, 462, 462, 462, 462, 0, 0]);
    const odd = [1, 2, 3, 4].map((d) => dailyTarget(s(2250, '1234'), d));
    expect(odd).toEqual([563, 563, 562, 562]);
    expect(odd.reduce((a, b) => a + b)).toBe(2250);
    expect(dailyTarget(s(1200, '135'), 2)).toBe(0);
    expect(dailyTarget(null, 1)).toBe(0);
  });
});

describe('the balance — derived from the days', () => {
  it('is worked minus due over every tracked day', async () => {
    await work('2030-03-04', 540);
    await work('2030-03-05', 480);
    await work('2030-03-06', 420);
    await work('2030-03-07', 480);
    // Saturday's work counts too: the day asks for nothing.
    await work('2030-03-09', 120);
    const acc = await account('2030-03-10');
    expect(acc).toMatchObject({ start: '2030-03-04', balance: 1920 + 120 - 2400 });
    expect(acc.months).toEqual([{ month: '2030-03', due: 2400, worked: 2040, diff: -360, booked: 0, paid_out: 0, balance_end: -360 }]);
    // Days before the account starts are not counted.
    await work('2030-03-01', 600);
    expect((await account('2030-03-10')).balance).toBe(-360);
  });

  it('a holiday asks for nothing', async () => {
    const april = await days('2030-04');
    const easterMonday = april.find((d) => d.date === '2030-04-22')!;
    expect(easterMonday).toMatchObject({ holiday: 'Ostermontag', target: 0, due: 0, diff: 0 });
    expect(april.find((d) => d.date === '2030-04-23')).toMatchObject({ target: 480, due: 480, diff: -480 });
  });

  it('absences cover the target — comp time does not, it is paid from the balance', async () => {
    await request(app).post(`/api/employees/${anna}/entitlements`).set('Cookie', ADMIN).send({ year: 2030, days: 25 }).expect(201);
    await leave({ type: 'vacation', start_date: '2030-03-12' });
    await leave({ type: 'sick', start_date: '2030-03-14', half_day: true });
    await leave({ type: 'comp_time', start_date: '2030-03-15' });
    await work('2030-03-11', 480);
    await work('2030-03-13', 480);
    await work('2030-03-14', 240);
    const week = (await days('2030-03')).filter((d) => d.date >= '2030-03-11' && d.date <= '2030-03-15');
    expect(week.map((d) => [d.absence, d.credited, d.due, d.diff])).toEqual([
      [null, 0, 480, 0],
      ['vacation', 480, 0, 0],
      [null, 0, 480, 0],
      ['sick', 240, 240, 0],
      ['comp_time', 0, 480, -480],
    ]);
    // The days say when somebody was away and for how long: a colleague's are not Bob's to read.
    await request(app).get(`/api/flex/days?employee_id=${anna}&month=2030-03`).set('Cookie', BOB).expect(403);
  });

  it('a new schedule changes the days from its date on, not before', async () => {
    await work('2030-03-04', 480);
    const before = (await account('2030-03-31')).months[0];
    // Part-time from April: 20 h on Monday to Wednesday.
    await schedule({ valid_from: '2030-04-01', weekly_minutes: 1200, work_days: '123' }).expect(201);
    const after = await account('2030-04-07');
    expect(after.months[0]).toEqual(before);
    expect(after.months[1]).toMatchObject({ month: '2030-04', due: 1200 });
  });

  it('flags days above the daily maximum from the settings', async () => {
    await work('2030-03-04', 660);
    const flagged = (await days('2030-03')).filter((d) => d.over_max).map((d) => d.date);
    expect(flagged).toEqual(['2030-03-04']);
    const settings = (await request(app).get('/api/leave/settings').set('Cookie', ADMIN)).body.settings;
    await request(app).put('/api/leave/settings').set('Cookie', ADMIN).send({ ...settings, daily_max_minutes: 720 }).expect(200);
    expect((await days('2030-03')).some((d) => d.over_max)).toBe(false);
  });
});

describe('overtime and the ledger', () => {
  it('overtime is the balance above the cap; a payout takes it out of the account', async () => {
    const settings = (await request(app).get('/api/leave/settings').set('Cookie', ADMIN)).body.settings;
    await request(app).put('/api/leave/settings').set('Cookie', ADMIN).send({ ...settings, flex_cap_minutes: 600 }).expect(200);
    // Brought in when the account started: 15 h, a full week worked as asked.
    await book({ kind: 'opening', minutes: 900, effective_date: '2030-03-04' }).expect(201);
    for (const d of ['04', '05', '06', '07', '08']) await work(`2030-03-${d}`, 480);
    expect(await account('2030-03-08')).toMatchObject({ balance: 900, cap: 600, over_cap: 300 });

    // Paying out more than is in the account is refused; the overtime is not.
    await book({ kind: 'payout', minutes: 901, effective_date: '2030-03-08' }).expect(409);
    const paid = (await book({ kind: 'payout', minutes: 300, effective_date: '2030-03-08', note: 'March payroll' }).expect(201)).body;
    expect(paid).toMatchObject({ kind: 'payout', minutes: -300, actor: 'admin' });
    const acc = await account('2030-03-08');
    expect(acc).toMatchObject({ balance: 600, over_cap: 0 });
    expect(acc.months[0]).toMatchObject({ booked: 900, paid_out: 300, balance_end: 600 });
    // Before its date, the payout has not happened.
    expect((await account('2030-03-07')).balance).toBe(900);
  });

  it('the floor flags a balance too far below zero', async () => {
    await book({ kind: 'adjustment', minutes: -1500, effective_date: '2030-03-04', note: 'Correction after audit' }).expect(201);
    expect(await account('2030-03-04')).toMatchObject({ balance: -1500 - 480, floor: -1200, under_floor: 780 });
  });

  it('only the office books, a correction says why, and there must be an account', async () => {
    await book({ kind: 'opening', minutes: 60 }, ANNA).expect(403);
    await schedule({ valid_from: '2030-05-01', weekly_minutes: 2400, work_days: '12345' }, anna).set('Cookie', ANNA).expect(403);
    await book({ kind: 'adjustment', minutes: 60 }).expect(422);
    await book({ kind: 'payout', minutes: -60 }).expect(422);
    await book({ kind: 'bonus', minutes: 60 }).expect(422);
    const bob = (db.prepare("SELECT id FROM employees WHERE email = 'bob@0815software.example'").get() as { id: number }).id;
    await request(app).post(`/api/employees/${bob}/flex-entries`).set('Cookie', ADMIN).send({ kind: 'opening', minutes: 60 }).expect(409);
    // Nothing is edited or deleted: there is no route for it.
    await request(app).delete(`/api/employees/${anna}/flex-entries`).set('Cookie', ADMIN).expect(404);
  });

  it('a person reads their own account without naming themselves', async () => {
    await work('2030-03-04', 500);
    const own = (await request(app).get('/api/flex/account?as_of=2030-03-04').set('Cookie', ANNA).expect(200)).body;
    expect(own).toMatchObject({ employee_id: anna, balance: 20 });
  });
});

describe('the month for payroll', () => {
  it('one line per person with an account, hours as decimals, names neutralised', async () => {
    await request(app).put(`/api/employees/${anna}`).set('Cookie', ADMIN).send({ name: '=HYPERLINK("x")', email: 'anna@0815software.example' }).expect(200);
    // A month already over: March 2026, 22 work days and no holiday in Austria.
    await schedule({ valid_from: '2026-03-02', weekly_minutes: 2400, work_days: '12345' }).expect(201);
    await work('2026-03-02', 510);
    await book({ kind: 'payout', minutes: 30, effective_date: '2026-03-02' }).expect(201);
    const csv = (await request(app).get('/api/export/flex.csv?month=2026-03').set('Cookie', ADMIN).expect(200)).text;
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toBe('employee,email,month,due_hours,worked_hours,difference_hours,paid_out_hours,balance_hours,over_cap_hours');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(`"'=HYPERLINK(""x"")",anna@0815software.example,2026-03,176.00,8.50,-167.50,0.50,-168.00,0.00`);
    // A month nobody's account has reached yet is empty, not an error.
    expect((await request(app).get('/api/export/flex.csv?month=2030-03').set('Cookie', ADMIN).expect(200)).text.trim().split('\r\n')).toHaveLength(1);
    await request(app).get('/api/export/flex.csv?month=2030-3').set('Cookie', ADMIN).expect(422);
  });

  it('the overview lists everyone with an account', async () => {
    // Anna's account starts in 2030 — today it has not begun.
    expect((await request(app).get('/api/flex/overview').set('Cookie', ADMIN).expect(200)).body.rows).toEqual([]);
    await schedule({ valid_from: '2026-03-02', weekly_minutes: 2400, work_days: '12345' }).expect(201);
    const rows = (await request(app).get('/api/flex/overview').set('Cookie', ADMIN).expect(200)).body.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ employee_id: anna, over_cap: 0 });
    expect(rows[0].balance).toBeLessThan(0);
  });
});

describe('a second payout', () => {
  it('dated before the first cannot take the same hours again', async () => {
    await work('2030-03-04', 1080); // +10:00
    for (const d of ['2030-03-05', '2030-03-06', '2030-03-07', '2030-03-08']) await work(d, 480);
    await book({ kind: 'payout', minutes: 400, effective_date: '2030-03-08' }).expect(201);
    const twice = await book({ kind: 'payout', minutes: 400, effective_date: '2030-03-05' }).expect(409);
    expect(twice.body.error).toBe('Only 3.33 h are in the account on 2030-03-08, after the payout booked for that day');
    await book({ kind: 'payout', minutes: 200, effective_date: '2030-03-05' }).expect(201);
    expect((await account('2030-03-08')).balance).toBe(0);
    // The days after, not booked yet, are no reason to refuse.
    await work('2030-03-11', 540);
    await book({ kind: 'payout', minutes: 60, effective_date: '2030-03-11' }).expect(201);
  });
});

describe('a schedule entered wrongly', () => {
  const list = async () => (await request(app).get(`/api/employees/${anna}/schedules`).set('Cookie', ADMIN).expect(200)).body;
  const remove = (values: Record<string, unknown>, cookie = ADMIN) => request(app).post(`/api/employees/${anna}/schedules/remove`).set('Cookie', cookie).send(values);

  it('is corrected from its own date on, with the reason, and the wrong row stays readable', async () => {
    await schedule({ valid_from: '2030-03-04', weekly_minutes: 1200, work_days: '12345' }).expect(409);
    const said = { valid_from: '2030-03-04', weekly_minutes: 1200, work_days: '12345', correct: true };
    expect((await schedule(said).expect(422)).body.details[0].field).toBe('note');
    await schedule({ ...said, note: '20 h, not 40' }).expect(201);
    expect((await days('2030-03')).find((d) => d.date === '2030-03-04')!.target).toBe(240);
    expect(await list()).toMatchObject({
      schedules: [{ valid_from: '2030-03-04', weekly_minutes: 1200, note: '20 h, not 40', actor: 'admin' }],
      corrections: [{ valid_from: '2030-03-04', weekly_minutes: 2400, removed: 0 }],
    });
    // Corrected again: the newest holds.
    await schedule({ ...said, weekly_minutes: 1500, note: '25 h' }).expect(201);
    expect((await request(app).get(`/api/employees/${anna}`).set('Cookie', ADMIN)).body.weekly_minutes).toBeNull(); // starts in 2030
    expect((await days('2030-03')).find((d) => d.date === '2030-03-04')!.target).toBe(300);
    await schedule({ ...said, valid_from: '2030-04-01', note: 'x' }).expect(404);
  });

  it('is taken away when it should not start on that date at all — and can be entered again', async () => {
    await schedule({ valid_from: '2030-01-07', weekly_minutes: 2400, work_days: '12345' }).expect(201);
    expect((await account('2030-03-08')).start).toBe('2030-01-07');
    await remove({ valid_from: '2030-01-07' }).expect(422);
    await remove({ valid_from: '2030-01-08', note: 'x' }).expect(404);
    await remove({ valid_from: '2030-01-07', note: 'started in March' }, ANNA).expect(403);
    await remove({ valid_from: '2030-01-07', note: 'started in March' }).expect(200);
    expect((await account('2030-03-08')).start).toBe('2030-03-04');
    expect((await list()).corrections.map((c: { removed: number }) => c.removed)).toEqual([0, 1]);
    await schedule({ valid_from: '2030-01-07', weekly_minutes: 2310, work_days: '12345' }).expect(201);
    expect((await account('2030-03-08')).start).toBe('2030-01-07');
  });

  it('an older database gets the corrections, its rows unchanged', () => {
    const work = mkdtempSync(join(tmpdir(), 'schedules-'));
    try {
      const path = join(work, 'data.db');
      const old = openDb(path);
      old.exec(`
        DROP VIEW work_schedules_in_force; DROP TABLE work_schedules;
        CREATE TABLE work_schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, employee_id INTEGER NOT NULL REFERENCES employees(id), valid_from TEXT NOT NULL,
          weekly_minutes INTEGER, work_days TEXT NOT NULL, note TEXT, actor TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (employee_id, valid_from));
        INSERT INTO employees (id, name, created_at) VALUES (1, 'A', 'x');
        INSERT INTO work_schedules VALUES (7, 1, '2026-01-01', 1200, '12345', NULL, 'office', 'x');
      `);
      old.close();
      const db2 = openDb(path);
      addSchedule(db2, 1, { validFrom: '2026-01-01', weeklyMinutes: 2400, workDays: '12345', note: 'typo', correct: true }, 'office');
      expect(listSchedules(db2, 1).map((s) => [s.id, s.weekly_minutes])).toEqual([[8, 2400]]);
      db2.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('somebody who left', () => {
  const save = (values: Record<string, unknown>) =>
    request(app).put(`/api/employees/${anna}`).set('Cookie', ADMIN).send({ name: 'Anna', email: 'anna@0815software.example', ...values });

  it('owes nothing after the last day; the balance stands and can still be settled', async () => {
    for (const d of ['2030-03-04', '2030-03-05', '2030-03-06']) await work(d, 500);
    await save({ left_on: '2030-03-06' }).expect(200);
    expect((await account('2030-12-31')).balance).toBe(60);
    expect((await account('2030-12-31')).months.map((m: { month: string }) => m.month)).toEqual(['2030-03']);
    expect(flexOverview(db, '2030-12-31').find((r) => r.employee_id === anna)).toMatchObject({ balance: 60, left_on: '2030-03-06' });
    await book({ kind: 'payout', minutes: 60, effective_date: '2030-05-31' }).expect(201);
    expect((await account('2030-12-31')).months.at(-1)).toMatchObject({ month: '2030-05', paid_out: 60, balance_end: 0 });
    // Settled: off the team's list, and in payroll only for the months something was booked.
    expect(flexOverview(db, '2030-12-31').some((r) => r.employee_id === anna)).toBe(false);
    const admin = { actor: 'admin', access: 'manage' as const };
    expect(flexMonthCsv(db, '2030-05', admin, '2030-12-31')).toContain('anna@');
    expect(flexMonthCsv(db, '2030-06', admin, '2030-12-31')).not.toContain('anna@');
  });

  it('records nothing after it, and cannot leave before what is recorded', async () => {
    await work('2030-03-05', 480);
    expect((await save({ left_on: '2030-03-04' }).expect(409)).body.error).toContain('Hours are recorded up to 2030-03-05');
    await leave({ type: 'unpaid', start_date: '2030-03-11', end_date: '2030-03-12' });
    expect((await save({ left_on: '2030-03-08' }).expect(409)).body.error).toContain('Leave is entered up to 2030-03-12');
    await save({ left_on: '2030-03-12' }).expect(200);
    const late = await request(app).post('/api/entries').set('Cookie', ADMIN).send({ employee_id: anna, project_id: project, entry_date: '2030-03-13', minutes: 60 }).expect(422);
    expect(late.body.details).toEqual([{ field: 'entry_date', message: "Anna's last day was 2030-03-12" }]);
    await request(app).post('/api/leave/requests').set('Cookie', ADMIN).send({ employee_id: anna, type: 'unpaid', start_date: '2030-03-12', end_date: '2030-03-14' }).expect(422);
    // Left out it stays, sent empty it is taken back.
    expect((await save({}).expect(200)).body.left_on).toBe('2030-03-12');
    expect((await save({ left_on: null }).expect(200)).body.left_on).toBeNull();
    await save({ left_on: '2030-02-30' }).expect(422);
  });

  it('is not known to colleagues as having an end date', async () => {
    await save({ left_on: '2030-06-30' }).expect(200);
    const seen = async (cookie: string) =>
      (await request(app).get('/api/employees').set('Cookie', cookie).expect(200)).body.employees.find((e: { id: number }) => e.id === anna).left_on;
    expect(await seen(BOB)).toBeNull();
    expect(await seen(ANNA)).toBe('2030-06-30');
    expect(await seen(ADMIN)).toBe('2030-06-30');
  });
});

describe('the overview adds up without walking the days', () => {
  it('and comes to the figure the account comes to, whatever the days hold', () => {
    const admin = { actor: 'admin', access: 'manage' as const };
    rewriteHistory(db, () => db.exec('DELETE FROM work_schedules; DELETE FROM time_entries'));
    // A small fixed-seed generator: the same accounts on every run.
    let state = 7;
    const pick = (n: number): number => (state = (state * 48271) % 2147483647) % n;
    const day = (n: number): string => new Date(Date.UTC(2028, 0, 1 + n)).toISOString().slice(0, 10);
    const people = (db.prepare('SELECT id FROM employees').all() as { id: number }[]).map((e) => e.id);
    for (const person of people) {
      const starts = new Set([pick(200), 200 + pick(200), 400 + pick(200)]);
      for (const at of starts) {
        db.prepare("INSERT INTO work_schedules (employee_id, valid_from, weekly_minutes, work_days, actor, created_at) VALUES (?, ?, ?, ?, 'a', 'x')").run(
          person,
          day(at),
          [2400, 2310, 1111, null][pick(4)],
          ['12345', '135', '1234567', '67'][pick(4)],
        );
      }
      for (let d = 0; d < 700; d += 1 + pick(3)) {
        db.prepare("INSERT INTO time_entries (employee_id, project_id, entry_date, minutes, billable, created_at) VALUES (?, ?, ?, ?, 1, 'x')").run(person, project, day(d), 30 + pick(900));
      }
      for (let i = 0; i < 25; i += 1) {
        const from = pick(690);
        const half = pick(3) === 0;
        db.prepare("INSERT INTO leave_requests (employee_id, type, start_date, end_date, half_day, status, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, 'x', 'a')").run(
          person,
          ['vacation', 'sick', 'comp_time', 'unpaid', 'special'][pick(5)],
          day(from),
          day(half ? from : from + pick(9)),
          half ? 1 : 0,
          ['approved', 'approved', 'requested'][pick(3)],
        );
      }
      // Every other person left on some day, not always before the date looked at.
      if (pick(2) === 0) db.prepare('UPDATE employees SET left_on = ? WHERE id = ?').run(day(250 + pick(400)), person);
      db.prepare("INSERT INTO flex_entries (employee_id, kind, minutes, effective_date, actor, created_at) VALUES (?, 'adjustment', ?, ?, 'a', 'x')").run(person, pick(5000) - 2500, day(pick(700)));
    }
    let compared = 0;
    for (const asOf of [day(150), day(333), day(366), day(505), day(699)]) {
      for (const row of flexOverview(db, asOf)) {
        const account = flexAccount(db, row.employee_id, asOf, admin);
        expect(flexBalance(db, row.employee_id, asOf), `${row.employee_id} ${asOf}`).toBe(account.balance);
        const month = `${asOf.slice(0, 7)}-01`;
        const days = flexDays(db, row.employee_id, account.start! > month ? account.start! : month, asOf, admin);
        expect(row).toEqual({
          employee_id: row.employee_id,
          employee_name: account.employee_name,
          balance: account.balance,
          over_cap: account.over_cap,
          under_floor: account.under_floor,
          days_over_max: days.filter((d) => d.over_max).length,
          left_on: (db.prepare('SELECT left_on FROM employees WHERE id = ?').get(row.employee_id) as { left_on: string | null }).left_on,
        });
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(12);
    expect(accountsOverCap(db, day(699))).toBe(flexOverview(db, day(699)).filter((r) => r.over_cap > 0).length);
  });
});
