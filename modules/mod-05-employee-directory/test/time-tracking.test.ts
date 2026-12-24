import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type Database from 'better-sqlite3';
import request from 'supertest';
import type { Express } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { addDays, createDepartment, createEmployee, todayIso } from '../server/directory.js';
import { offboardEmployee, reactivateEmployee } from '../server/leaving.js';
import { buildPlatform, type PlatformHooks } from '../server/platform.js';
import { reportOf, tellSoon, tellTimeTracking } from '../server/time-tracking.js';

/**
 * Telling MOD-11 the last day (server/time-tracking.ts), through the real
 * client in platform.ts. MOD-11 is a small server here that answers as its
 * `PUT /api/directory/last-day` does — modules/mod-11-time-tracking/test/
 * directory-peer.test.ts pins those answers, and deploy/smoke-stack.mjs lets
 * the two real modules talk to each other.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const HOUR = 60 * 60_000;
const soon = addDays(todayIso(), 10);

let db: Database.Database;
let app: Express;
let platform: PlatformHooks;
let cookie: string;
let anna: number;
let bob: number;
let server: Server;
let calls: { path: string; token: unknown; body: { email: string; last_day: string | null; actor: string } }[];
let answer: (email: string) => { status: number; body: unknown };

const listen = (port = 0) => new Promise<number>((ok) => server.listen(port, '127.0.0.1', () => ok((server.address() as AddressInfo).port)));
const close = () => new Promise<void>((ok) => (server.closeAllConnections(), server.close(() => ok())));

beforeEach(async () => {
  calls = [];
  answer = () => ({ status: 200, body: {} });
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw);
      calls.push({ path: `${req.method} ${req.url}`, token: req.headers['x-service-token'], body });
      const { status, body: said } = answer(body.email);
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(said));
    });
  });
  const port = await listen();
  db = openDb(':memory:');
  platform = buildPlatform({ timeTrackingUrl: `http://127.0.0.1:${port}/`, peerToken: 'my-own-token', serviceToken: 'not-for-peers' });
  app = createApp({ db, auth, platform });
  cookie = `${COOKIE_NAME}=${openSessions(db, auth).create('hr@example.com', 'manage')}`;
  const departmentId = createDepartment(db, { name: 'Ops', code: 'OPS', parentId: null });
  const base = { departmentId, jobTitle: 'Clerk', managerId: null, phone: null, location: null, startDate: '2025-01-01' };
  anna = createEmployee(db, { ...base, name: 'Anna', email: 'Anna@example.com' });
  bob = createEmployee(db, { ...base, name: 'Bob', email: 'bob@example.com' });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (server.listening) await close();
});

const post = (path: string, body: object = {}) => request(app).post(`/api/employees/${anna}${path}`).set('Cookie', cookie).send(body);
const state = (id = anna) => reportOf(db, id)?.state;

describe('MOD-11 is told', () => {
  it('the day, by address and with the person who entered it — and that they stay', async () => {
    const { body } = await post('/offboard', { last_day: soon }).expect(200);
    expect(body.leaving).toMatchObject({ tells_time_tracking: true, time_tracking: { state: 'told', problem: null } });
    await request(app).put(`/api/employees/${anna}/last-day`).set('Cookie', cookie).send({ last_day: addDays(soon, 1) }).expect(200);
    await post('/reactivate').expect(200);
    expect(calls).toEqual([soon, addDays(soon, 1), null].map((last_day) => ({ path: 'PUT /api/directory/last-day', token: 'my-own-token', body: { email: 'Anna@example.com', last_day, actor: 'hr@example.com' } })));
    // Told once is told: the tick has nothing left to say.
    await tellTimeTracking(db, platform);
    expect(calls).toHaveLength(3);
  });

  it('later, when it is away now: the offboarding stands, waits visibly and arrives by itself', async () => {
    const { port } = server.address() as AddressInfo;
    await close();
    const { body } = await post('/offboard', { last_day: soon }).expect(200);
    expect(body.last_day).toBe(soon);
    expect(body.leaving.time_tracking).toMatchObject({ state: 'waiting', problem: expect.stringContaining('does not answer') });
    await listen(port);
    await tellTimeTracking(db, platform);
    expect(state()).toBe('told');
  });

  it('nothing when it is not wired — the row waits, and asking for it says what is missing', async () => {
    app = createApp({ db, auth });
    const { body } = await post('/offboard', { last_day: soon }).expect(200);
    expect(body.leaving).toMatchObject({ tells_time_tracking: false, time_tracking: { state: 'waiting', asked_at: null } });
    await post('/last-day/tell').expect(501);
    expect(calls).toEqual([]);
    // Wired later, it hears of whoever left before.
    await tellTimeTracking(db, platform);
    expect(calls).toHaveLength(1);
  });

  it('does not keep the person at the screen waiting for one that hangs', async () => {
    offboardEmployee(db, anna, soon, 'hr@example.com');
    let release = () => {};
    const hangs: PlatformHooks = { async audit() {}, tellLastDay: () => new Promise<void>((ok) => (release = ok)) };
    await tellSoon(db, hangs, anna, 10);
    expect(state()).toBe('waiting');
    release();
    await tellTimeTracking(db, { async audit() {} });
    await vi.waitFor(() => expect(state()).toBe('told'));
  });
});

describe('what MOD-11 answers', () => {
  const booked = { status: 409, body: { error: 'Hours are recorded up to 2027-01-04 — correct them first', booked_after: { what: 'hours', last: '2027-01-04' } } };

  it('a refusal is shown with what is booked, asked again within the hour, and not for ever', async () => {
    answer = () => booked;
    const { body } = await post('/offboard', { last_day: soon }).expect(200);
    expect(body.last_day).toBe(soon);
    expect(body.leaving.time_tracking).toMatchObject({ state: 'refused', booked: 'hours', booked_last: '2027-01-04' });
    await tellTimeTracking(db, platform);
    expect(calls).toHaveLength(1);
    await tellTimeTracking(db, platform, undefined, Date.now() + 31 * 24 * HOUR);
    expect(calls).toHaveLength(1);
    // The hours are corrected over there; nobody has to come back here.
    answer = () => ({ status: 200, body: {} });
    await tellTimeTracking(db, platform, undefined, Date.now() + HOUR + 1000);
    expect(reportOf(db, anna)).toMatchObject({ state: 'told', problem: null, booked: null, booked_last: null });
  });

  it('nobody carries the address: said as that — but a 404 that does not say so is a fault, not an answer', async () => {
    answer = () => ({ status: 404, body: { error: 'Nobody in time tracking carries this address', matches: 0 } });
    expect((await post('/offboard', { last_day: soon }).expect(200)).body.leaving.time_tracking.state).toBe('unknown');
    answer = () => ({ status: 404, body: { error: 'Not found' } });
    expect((await post('/last-day/tell').expect(200)).body.leaving.time_tracking).toMatchObject({ state: 'waiting', problem: 'Not found (404)' });
    answer = () => ({ status: 409, body: { error: '2 people in time tracking carry this address — only one may', matches: 2 } });
    expect((await post('/last-day/tell').expect(200)).body.leaving.time_tracking).toMatchObject({ state: 'refused', booked: null, problem: expect.stringContaining('2 people') });
  });

  it('a fault for one person does not hold up the others; being away does', async () => {
    offboardEmployee(db, anna, soon, 'hr@example.com');
    offboardEmployee(db, bob, soon, 'hr@example.com');
    answer = (email) => (email === 'bob@example.com' ? { status: 200, body: {} } : { status: 500, body: { error: 'Internal server error' } });
    await tellTimeTracking(db, platform);
    expect([state(), state(bob)]).toEqual(['waiting', 'told']);
    let asked = 0;
    const away: PlatformHooks = { async audit() {}, async tellLastDay() { asked += 1; throw new Error('gone'); } };
    offboardEmployee(db, createEmployee(db, { name: 'Eve', email: 'eve@example.com', departmentId: 1, jobTitle: 'x', managerId: null, phone: null, location: null, startDate: '2025-01-01' }), soon, 'hr@example.com');
    await tellTimeTracking(db, away);
    expect(asked).toBe(1);
  });

  it('the answer to an older day is not taken for the newer one', async () => {
    offboardEmployee(db, anna, soon, 'hr@example.com');
    const told: (string | null)[] = [];
    const slow: PlatformHooks = {
      async audit() {},
      async tellLastDay({ lastDay }) {
        told.push(lastDay);
        // While MOD-11 thinks about the first, HR takes it back.
        if (told.length === 1) reactivateEmployee(db, anna, 'hr@example.com');
      },
    };
    await tellTimeTracking(db, slow);
    expect(state()).toBe('waiting');
    await tellTimeTracking(db, slow);
    expect(told).toEqual([soon, null]);
    expect(state()).toBe('told');
  });

  it('the newer day is not sent while the older is on its way — they could arrive the other way round', async () => {
    offboardEmployee(db, anna, soon, 'hr@example.com');
    const sent: (string | null)[] = [];
    let arrived = () => {};
    const slow: PlatformHooks = {
      async audit() {},
      tellLastDay({ lastDay }) {
        sent.push(lastDay);
        return sent.length === 1 ? new Promise<void>((ok) => (arrived = ok)) : Promise.resolve();
      },
    };
    const first = tellTimeTracking(db, slow);
    await vi.waitFor(() => expect(sent).toEqual([soon]));
    reactivateEmployee(db, anna, 'hr@example.com');
    const second = tellTimeTracking(db, slow, anna);
    await new Promise((ok) => setImmediate(ok));
    expect(sent).toEqual([soon]);
    arrived();
    await Promise.all([first, second]);
    expect(sent).toEqual([soon, null]);
  });
});

it('an erased person is told no more, and leaves no report behind', async () => {
  answer = () => ({ status: 500, body: {} });
  await post('/offboard', { last_day: addDays(todayIso(), -1) }).expect(200);
  await post('/erase').expect(200);
  expect(reportOf(db, anna)).toBeNull();
  await post('/last-day/tell').expect(409);
  calls = [];
  await tellTimeTracking(db, platform);
  expect(calls).toEqual([]);
  await request(app).post(`/api/employees/${bob}/last-day/tell`).set('Cookie', cookie).expect(409);
});
