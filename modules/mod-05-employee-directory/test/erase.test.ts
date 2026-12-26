import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { addDays, createDepartment, createEmployee, todayIso } from '../server/directory.js';
import { offboardEmployee } from '../server/leaving.js';

/** Taking a person who has left out of the directory (GDPR Art. 17). */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false };
let db: Database.Database;
let app: Express;
let anna: number;
let bob: number;
const as = (access: AccessLevel, actor: string) => `${COOKIE_NAME}=${openSessions(db, auth).create(actor, access)}`;

beforeEach(async () => {
  db = openDb(':memory:');
  app = createApp({ db, auth });
  const dept = createDepartment(db, { name: 'Engineering', code: 'ENG', parentId: null });
  const base = { departmentId: dept, startDate: '2025-01-01' };
  anna = createEmployee(db, { ...base, name: 'Anna Huber', email: 'anna@example.com', phone: '+43 1 111', jobTitle: 'Head of Falconry', managerId: null, location: 'Rust' });
  bob = createEmployee(db, { ...base, name: 'Bob', email: 'bob@example.com', phone: null, jobTitle: 'Engineer', managerId: anna, location: 'Vienna' });
  const ANNA = as('view', 'Anna@Example.com');
  await request(app).put('/api/me/profile').set('Cookie', ANNA).send({ private_phone: '+43 664 123', emergency_name: 'Max Huber' }).expect(200);
  const { body } = await request(app).post('/api/me/profile/requests').set('Cookie', ANNA).send({ field: 'name', value: 'Anna Berger', reason: 'after the divorce' }).expect(201);
  await request(app).post(`/api/profile-requests/${body.id}/approve`).set('Cookie', as('edit', 'hr@example.com')).send({ note: 'saw the papers' }).expect(200);
  await request(app).post('/api/me/profile/requests').set('Cookie', ANNA).send({ field: 'address', value: 'Seegasse 3' }).expect(201);
});

const erase = (access: AccessLevel = 'manage') => request(app).post(`/api/employees/${anna}/erase`).set('Cookie', as(access, 'hr@example.com'));
const leave = () => {
  db.prepare('UPDATE employees SET manager_id = NULL WHERE id = ?').run(bob);
  offboardEmployee(db, anna, addDays(todayIso(), -1), 'Anna@example.com');
};

describe('erasing a person', () => {
  it('needs manage, and somebody who has left', async () => {
    await erase('edit').expect(403);
    expect((await erase().expect(409)).body.error).toMatch(/offboarded/);
  });

  it('leaves the record and nothing of the person — former names, reasons and their own steps included', async () => {
    leave();
    const { body } = await erase().expect(200);
    expect(body).toMatchObject({ id: anna, name: `Former employee ${anna}`, status: 'offboarded', start_date: '2025-01-01' });
    const tables = ['employees', 'employee_private', 'profile_requests', 'profile_changes', 'employment_events', 'last_day_reports'].map((t) => db.prepare(`SELECT * FROM ${t}`).all());
    expect(JSON.stringify(tables)).not.toMatch(/anna|huber|berger|divorce|papers|Seegasse|Falconry|664/i);
    // Who decided stays: that is somebody else's step.
    expect(JSON.stringify(tables)).toContain('hr@example.com');
  });

  it('is final: not twice, not edited, not brought back', async () => {
    leave();
    await erase().expect(200);
    await erase().expect(409);
    const HR = as('manage', 'hr@example.com');
    await request(app).post(`/api/employees/${anna}/reactivate`).set('Cookie', HR).expect(409);
    const row = db.prepare('SELECT department_id FROM employees WHERE id = ?').get(anna) as { department_id: number };
    await request(app)
      .put(`/api/employees/${anna}`)
      .set('Cookie', HR)
      .send({ name: 'Anna', email: 'anna@example.com', job_title: 'X', department_id: row.department_id, start_date: '2025-01-01' })
      .expect(409);
  });
});

describe('erasing only the private data', () => {
  it('takes former names with it and ends a request that is still waiting', async () => {
    await request(app).delete(`/api/employees/${anna}/private`).set('Cookie', as('edit', 'hr@example.com')).expect(200);
    const requests = db.prepare('SELECT field, proposed, reason, decision_note, status FROM profile_requests ORDER BY id').all();
    expect(requests).toEqual([
      { field: 'name', proposed: '(erased)', reason: null, decision_note: null, status: 'approved' },
      // Approved later it would have written "(erased)" as the address.
      { field: 'address', proposed: '(erased)', reason: null, decision_note: null, status: 'withdrawn' },
    ]);
    expect(db.prepare('SELECT name FROM employees WHERE id = ?').get(anna)).toEqual({ name: 'Anna Berger' });
  });
});
