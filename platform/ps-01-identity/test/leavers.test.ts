/**
 * Who left, told to PS-02 so services delete what they keep for that person
 * (server/leavers.ts): PS-05's remembered browser sign-ins above all.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { leaverPass, type LeaverEvent } from '../server/leavers.js';
import type { SessionConfig } from '../server/auth.js';

const session: SessionConfig = { secret: 'test-secret', ttlHours: 12, secureCookie: false };
const as = (t: string) => ({ Authorization: `Bearer ${t}` });

let app: Express;
let db: Database.Database;

beforeEach(async () => {
  db = openDb(':memory:');
  await seed(db);
  app = createApp({ db, session, recordLeavers: true });
});

const login = async (email: string, password: string): Promise<string> =>
  (await request(app).post('/api/login').send({ org_slug: 'acme', email, password }).expect(200)).body.token as string;
const idOf = async (token: string, email: string): Promise<number> =>
  ((await request(app).get('/api/users').set(as(token))).body.users as { id: number; email: string }[]).find((u) => u.email === email)!.id;

describe('a person leaving becomes an event for PS-02', () => {
  it('is recorded when an account is disabled — once — and sent, then forgotten here', async () => {
    const owner = await login('owner@acme.test', 'demo-owner');
    const member = await idOf(owner, 'member@acme.test');
    await request(app).patch(`/api/users/${member}`).set(as(owner)).send({ name: 'Renamed' }).expect(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM person_left_outbox').get()).toEqual({ n: 0 });
    await request(app).patch(`/api/users/${member}`).set(as(owner)).send({ status: 'disabled' }).expect(200);
    await request(app).patch(`/api/users/${member}`).set(as(owner)).send({ status: 'disabled' }).expect(200);

    // PS-02 is down: nothing is lost, nothing is sent twice later.
    await expect(leaverPass(db, async () => Promise.reject(new Error('down')))).rejects.toThrow('down');
    const sent: LeaverEvent[] = [];
    expect(await leaverPass(db, async (e) => void sent.push(e))).toBe(1);
    expect(sent).toEqual([
      { type: 'identity.person_left', payload: { org_slug: 'acme', email: 'member@acme.test', reason: 'disabled', at: expect.any(String) }, idempotency_key: expect.stringMatching(/^ps-01:left:\d+$/) },
    ]);
    // The address does not stay here once PS-02 has it.
    expect(db.prepare('SELECT COUNT(*) AS n FROM person_left_outbox').get()).toEqual({ n: 0 });
  });

  it('carries the address an erasure overwrites', async () => {
    const owner = await login('owner@acme.test', 'demo-owner');
    await request(app).post(`/api/users/${await idOf(owner, 'member@acme.test')}/erase`).set(as(owner)).send({}).expect(200);
    const sent: LeaverEvent[] = [];
    await leaverPass(db, async (e) => void sent.push(e));
    expect(sent.map((e) => e.payload)).toEqual([expect.objectContaining({ email: 'member@acme.test', reason: 'erased' })]);
  });

  it('records nothing without PS-02', async () => {
    app = createApp({ db, session });
    const owner = await login('owner@acme.test', 'demo-owner');
    await request(app).patch(`/api/users/${await idOf(owner, 'member@acme.test')}`).set(as(owner)).send({ status: 'disabled' }).expect(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM person_left_outbox').get()).toEqual({ n: 0 });
  });
});
