import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { peerCallersFromEnv } from '../server/peer-callers.js';
import type { AuditInfo } from '../server/platform.js';
import { createEmployee, createProject } from '../server/tracking.js';

/**
 * The last working day from MOD-05 (server/directory-peer.ts). The answers here
 * are what modules/mod-05-employee-directory/test/time-tracking.test.ts has its
 * stand-in say; deploy/smoke-stack.mjs lets the two real modules talk.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const ROUTE = '/api/directory/last-day';

let db: Database.Database;
let app: Express;
let anna: number;
let ADMIN: string;
let events: AuditInfo[];

beforeEach(() => {
  events = [];
  db = openDb(':memory:');
  app = createApp({
    db,
    auth,
    platform: { async audit(e) { events.push(e); }, async fetchOffer() { return null; } },
    serviceToken: peerCallersFromEnv({ PEER_CALLERS: `mod-05-employee-directory:${sha('directory')}:employment mod-04-invoice-billing:${sha('billing')}:transfer mod-15-workspace:${sha('shell')}:read,session` }),
  });
  anna = createEmployee(db, { name: 'Anna', email: 'anna@example.com' });
  ADMIN = `${COOKIE_NAME}=${openSessions(db, auth).create('admin', 'manage')}`;
});

const say = (body: Record<string, unknown>, token: string | null = 'directory') => {
  const req = request(app).put(ROUTE);
  if (token !== null) void req.set('X-Service-Token', token);
  return req.send({ email: 'anna@example.com', actor: 'hr@example.com', ...body });
};
const leftOn = () => db.prepare('SELECT left_on FROM employees WHERE id = ?').pluck().get(anna);
const work = (date: string) => {
  const project = createProject(db, { name: 'P', client: null, billableDefault: false, active: true });
  return request(app).post('/api/entries').set('Cookie', ADMIN).send({ employee_id: anna, project_id: project, entry_date: date, minutes: 60 }).expect(201);
};

describe('who may say it', () => {
  it('the directory’s token, and none of the other modules’', async () => {
    for (const token of ['billing', 'shell', 'wrong', '', null]) await say({ last_day: '2030-10-31' }, token).expect(401);
    // Nor a person with a session: they have the Employees screen.
    await request(app).put(ROUTE).set('Cookie', ADMIN).send({ email: 'anna@example.com', actor: 'x', last_day: '2030-10-31' }).expect(401);
    expect(leftOn()).toBeNull();
    await say({ last_day: '2030-10-31' }).expect(200);
  });

  it('and that token opens nothing else', async () => {
    for (const path of ['/api/transfer/expense-claims', '/api/summary', '/api/inbox?for=a@b.c&level=view']) await request(app).get(path).set('X-Service-Token', 'directory').expect(401);
  });
});

describe('the last day', () => {
  it('is set, moved and taken back by address, whatever its case — once each, under the person who did it over there', async () => {
    expect((await say({ email: ' ANNA@Example.com ', last_day: '2030-10-31' }).expect(200)).body).toEqual({ left_on: '2030-10-31' });
    await say({ last_day: '2030-10-31' }).expect(200);
    await say({ last_day: '2030-11-30', actor: 'boss@example.com' }).expect(200);
    expect(leftOn()).toBe('2030-11-30');
    expect((await say({ last_day: null }).expect(200)).body).toEqual({ left_on: null });
    expect(leftOn()).toBeNull();
    const { changes } = (await request(app).get('/api/change-log').set('Cookie', ADMIN).expect(200)).body;
    expect(changes.map((c: { actor: string; route: string; subject: string; fields: string[] }) => [c.actor, c.route, c.subject, c.fields])).toEqual(
      ['hr@example.com', 'boss@example.com', 'hr@example.com'].map((actor) => [actor, `PUT ${ROUTE}`, String(anna), ['left_on']]),
    );
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({ actor: 'hr@example.com', action: 'employee.last_day_set', resource: `employee:${anna}`, metadata: { via: 'mod-05-employee-directory' } });
  });

  it('is refused while something is booked after it, naming what and until when', async () => {
    await work('2030-11-04');
    expect((await say({ last_day: '2030-10-31' }).expect(409)).body).toEqual({
      error: 'Hours are recorded up to 2030-11-04 — correct them first, or give that day as the last one',
      booked_after: { what: 'hours', last: '2030-11-04' },
    });
    const leave = { employee_id: anna, type: 'unpaid', start_date: '2030-11-11', end_date: '2030-11-12' };
    await request(app).post('/api/leave/requests').set('Cookie', ADMIN).send(leave).expect(201);
    expect((await say({ last_day: '2030-11-04' }).expect(409)).body.booked_after).toEqual({ what: 'leave', last: '2030-11-12' });
    expect(leftOn()).toBeNull();
    expect(events.map((e) => e.action)).not.toContain('employee.last_day_set');
    await say({ last_day: '2030-11-12' }).expect(200);
  });

  it('finds exactly one person or says so — and creates nobody', async () => {
    expect((await say({ email: 'nobody@example.com', last_day: '2030-10-31' }).expect(404)).body.matches).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM employees').pluck().get()).toBe(1);
    // The screens refuse a second one; a database from before that rule may hold it.
    db.prepare("INSERT INTO employees (name, email, created_at) VALUES ('Anna 2', 'Anna@example.com', '2020')").run();
    expect((await say({ last_day: '2030-10-31' }).expect(409)).body).toMatchObject({ matches: 2 });
    expect(leftOn()).toBeNull();
  });

  it('refuses half a message: a day left out is not "they stay", and a write names the person', async () => {
    await say({ last_day: '2030-10-31' }).expect(200);
    for (const bad of [{}, { last_day: '' }, { last_day: '2030-02-30' }, { last_day: null, actor: ' ' }, { last_day: null, email: '' }]) {
      const { body } = await say(bad).expect(422);
      expect(body.details).toHaveLength(1);
    }
    expect(leftOn()).toBe('2030-10-31');
  });
});
