import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { pruneAuthEvents } from '../server/retention.js';
import { seed } from '../server/seed.js';
import type { SessionConfig } from '../server/auth.js';

const session: SessionConfig = { secret: 'test-secret', ttlHours: 12, secureCookie: false };

let app: Express;
let db: Database.Database;

const as = (t: string) => ({ Authorization: `Bearer ${t}` });
const login = (email: string, password: string) =>
  request(app).post('/api/login').send({ org_slug: 'acme', email, password });

beforeEach(async () => {
  db = openDb(':memory:');
  await seed(db);
  app = createApp({ db, session });
});

describe('GDPR erasure', () => {
  it('anonymizes PII, blocks login, and keeps the row for referential integrity', async () => {
    const ownerToken = (await login('owner@acme.test', 'demo-owner').expect(200)).body.token as string;

    // Find the member to erase.
    const users = (await request(app).get('/api/users').set(as(ownerToken)).expect(200)).body.users as {
      id: number;
      email: string;
    }[];
    const member = users.find((u) => u.email === 'member@acme.test')!;
    expect(member).toBeDefined();

    const erased = await request(app).post(`/api/users/${member.id}/erase`).set(as(ownerToken)).expect(200);
    expect(erased.body.erased).toBe(true);
    expect(erased.body.user.email).toBe(`erased+${member.id}@invalid.example`);
    expect(erased.body.user.name).toBe('Erased User');

    // The erased user can no longer authenticate with the old credentials.
    await login('member@acme.test', 'demo-member').expect(401);

    // The row still exists (id preserved) — reads succeed and show anonymized PII.
    const fetched = await request(app).get(`/api/users/${member.id}`).set(as(ownerToken)).expect(200);
    expect(fetched.body.user.name).toBe('Erased User');

    // An erasure was recorded on the audit trail.
    const events = db.prepare("SELECT COUNT(*) AS n FROM auth_events WHERE type = 'user_erased'").get() as { n: number };
    expect(events.n).toBe(1);
  });

  it('leaves no address and no IP of theirs in the sign-in log, and the log itself ends', async () => {
    const ownerToken = (await login('owner@acme.test', 'demo-owner').expect(200)).body.token as string;
    await login('member@acme.test', 'mistyped').expect(401);
    const { id } = db.prepare("SELECT id FROM users WHERE email = 'member@acme.test'").get() as { id: number };
    const traces = () => (db.prepare("SELECT COUNT(*) AS n FROM auth_events WHERE meta LIKE '%member@acme.test%' OR (user_id = ? AND ip IS NOT NULL AND type != 'user_erased')").get(id) as { n: number }).n;
    expect(traces()).toBeGreaterThan(0);
    const before = (db.prepare('SELECT COUNT(*) AS n FROM auth_events').get() as { n: number }).n;
    await request(app).post(`/api/users/${id}/erase`).set(as(ownerToken)).expect(200);
    expect(traces()).toBe(0);
    // What happened stays, and so does everybody else's trace.
    expect((db.prepare('SELECT COUNT(*) AS n FROM auth_events').get() as { n: number }).n).toBe(before + 1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM auth_events WHERE type = 'login_ok' AND ip IS NOT NULL").get()).not.toEqual({ n: 0 });

    db.prepare("INSERT INTO auth_events (type, created_at) VALUES ('login_fail', '2020-01-01T00:00:00Z')").run();
    expect(pruneAuthEvents(db, 180)).toBe(1);
    expect(pruneAuthEvents(db, 180)).toBe(0);
  });

  it('requires user:write — a member cannot erase anyone', async () => {
    const memberToken = (await login('member@acme.test', 'demo-member').expect(200)).body.token as string;
    const users = (await request(app).get('/api/users').set(as(memberToken))).body.users as { id: number }[] | undefined;
    // member may not even list users; erase must be forbidden regardless.
    await request(app).post('/api/users/1/erase').set(as(memberToken)).expect(403);
    expect(users === undefined || Array.isArray(users)).toBe(true);
  });
});
