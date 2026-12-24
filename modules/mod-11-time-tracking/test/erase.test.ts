import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { eraseEmployee } from '../server/erase.js';

/** Taking a person who has left out of the time records — after the retention period, never before. */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false };
let db: Database.Database;
let app: Express;
let anna: number;
const as = (access: AccessLevel, actor = 'office@example') => `${COOKIE_NAME}=${openSessions(db, auth).create(actor, access)}`;
const T = '2025-03-03T10:00:00.000Z';

beforeEach(async () => {
  db = openDb(':memory:');
  app = createApp({ db, auth });
  const post = async (path: string, values: object, cookie = as('manage')) => (await request(app).post(path).set('Cookie', cookie).send(values).expect(201)).body as { id: number };
  anna = (await post('/api/employees', { name: 'Anna Huber', email: 'anna@example.com' })).id;
  db.prepare("INSERT INTO projects (id, name, client, active, created_at) VALUES (1, 'Project', 'Client', 1, ?)").run(T);
  const ANNA = as('edit', 'Anna@example.com');
  await post('/api/entries', { employee_id: anna, project_id: 1, entry_date: '2025-03-03', minutes: 90, note: 'Huber on site' }, ANNA);
  db.prepare("INSERT INTO leave_requests (employee_id, type, start_date, end_date, note, status, created_by, created_at) VALUES (?, 'sick', '2025-03-04', '2025-03-05', 'broken leg', 'approved', 'anna@example.com', ?)").run(anna, T);
  db.prepare("INSERT INTO expense_receipts (employee_id, receipt_date, merchant, category, gross_cents, paid_by, source, created_by, created_at, updated_at) VALUES (?, '2025-03-06', 'Hotel Huber', 'lodging', 9000, 'private', 'manual', 'anna@example.com', ?, ?)").run(anna, T, T);
  db.prepare("INSERT INTO expense_files (receipt_id, content_type, size_bytes, sha256, data, created_by, created_at) VALUES (1, 'image/png', 1, 'x', x'00', 'anna@example.com', ?)").run(T);
  db.prepare("INSERT INTO expense_bank_accounts (employee_id, holder, iban, actor, created_at) VALUES (?, 'Anna Huber', 'AT611904300234573201', 'anna@example.com', ?)").run(anna, T);
});

const TABLES = ['employees', 'time_entries', 'time_entry_events', 'leave_requests', 'expense_receipts', 'expense_files', 'expense_bank_accounts'];
const everything = () => JSON.stringify(TABLES.map((t) => db.prepare(`SELECT * FROM ${t}`).all()));

describe('erasing a person', () => {
  it('needs manage and is refused with the date while the period runs', async () => {
    await request(app).post(`/api/employees/${anna}/erase`).set('Cookie', as('edit')).expect(403);
    const res = await request(app).post(`/api/employees/${anna}/erase`).set('Cookie', as('manage')).expect(409);
    // The entry was written today, so its newest step counts from this year.
    expect(res.body.error).toMatch(/have to be kept until \d{4}-12-31/);
    expect(everything()).toContain('Anna Huber');
  });

  it('counts from the newest record: until the end of 2032 in Austria, 2033 in Germany', () => {
    expect(() => eraseEmployee(db, anna, { today: '2032-12-31', country: 'AT' })).toThrow('kept until 2032-12-31');
    expect(() => eraseEmployee(db, anna, { today: '2033-12-31', country: 'DE' })).toThrow('kept until 2033-12-31');
    eraseEmployee(db, anna, { today: '2033-01-01', country: 'AT' });
  });

  it('leaves the numbers and nothing of the person', () => {
    eraseEmployee(db, anna, { today: '2050-01-01', country: 'AT' });
    expect(everything()).not.toMatch(/anna|huber|leg|AT61/i);
    expect(db.prepare('SELECT name, email FROM employees WHERE id = ?').get(anna)).toEqual({ name: `Former employee ${anna}`, email: null });
    expect(db.prepare('SELECT SUM(minutes) AS m FROM time_entries').get()).toEqual({ m: 90 });
    expect(db.prepare('SELECT gross_cents FROM expense_receipts').get()).toEqual({ gross_cents: 9000 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM expense_files').get()).toEqual({ n: 0 });
    expect(() => eraseEmployee(db, anna, { today: '2050-01-01', country: 'AT' })).toThrow('already been erased');
  });

  it('waits for a claim that is still open', () => {
    db.prepare("INSERT INTO expense_claims (number, employee_id, title, status, submitted_by, submitted_at, rates_known, per_diem_mode, timezone) VALUES ('SP-1', ?, 'March', 'approved', 'anna@example.com', ?, 0, '24h', 'Europe/Vienna')").run(anna, T);
    expect(() => eraseEmployee(db, anna, { today: '2050-01-01', country: 'AT' })).toThrow('SP-1 is still open');
  });
});
