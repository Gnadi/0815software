import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import type { SessionConfig } from '../server/auth.js';
import type { HardeningConfig } from '../server/hardening.js';
import { serviceCaller } from '../server/callers.js';

/**
 * Every SSO module signs its users in from one container address. Twenty bad
 * logins typed into one module must not lock every other person out of it
 * (server/forwarded-login.ts) — and a caller without a token granted `login`
 * must not be able to choose its own bucket by inventing addresses.
 */

const session: SessionConfig = { secret: 'test-secret', ttlHours: 12, secureCookie: false };
const SERVICE_TOKEN = 's'.repeat(64);
/** A module granted only the directory: a real caller, but not one trusted to forward sign-ins. */
const DIRECTORY_ONLY = 'd'.repeat(64);
const RPM = 5;
const hardening: HardeningConfig = {
  rateLimitRpm: 1_000,
  loginRateLimitRpm: RPM,
  corsOrigins: [],
  hsts: false,
  requestTimeoutMs: 0,
  shellOrigins: [],
  trustProxy: 0,
};

let db: Database.Database;
let app: Express;

beforeEach(async () => {
  db = openDb(':memory:');
  await seed(db);
  app = createApp({
    db,
    session,
    hardening,
    callers: [
      serviceCaller('mod-03-inventory-management', SERVICE_TOKEN, ['directory', 'login']),
      serviceCaller('mod-08-reporting-suite', DIRECTORY_ONLY, ['directory']),
    ],
    sleep: async () => {},
  });
});

const login = (headers: Record<string, string>, email: string, password: string) =>
  request(app).post('/api/login').set(headers).send({ org_slug: 'acme', email, password });

const fromModule = (clientIp: string) => ({ 'X-Service-Token': SERVICE_TOKEN, 'X-Client-IP': clientIp });

describe('a login forwarded by a module', () => {
  it("keeps one user's bad passwords from locking another user out of the same module", async () => {
    for (let i = 0; i < RPM; i++) {
      expect((await login(fromModule('203.0.113.7'), 'member@acme.test', 'wrong')).status).toBe(401);
    }
    // That person, at that account, is now limited…
    expect((await login(fromModule('203.0.113.7'), 'member@acme.test', 'wrong')).status).toBe(429);
    // …but a colleague signing in through the same module container is not.
    expect((await login(fromModule('198.51.100.20'), 'admin@acme.test', 'demo-admin')).status).toBe(200);
  });

  it('keys on the account too, so one address cannot wear out a different account', async () => {
    for (let i = 0; i < RPM; i++) await login(fromModule('203.0.113.7'), 'member@acme.test', 'wrong');
    expect((await login(fromModule('203.0.113.7'), 'admin@acme.test', 'demo-admin')).status).toBe(200);
  });

  it('ignores X-Client-IP without the machine token — the socket address is the bucket, as before', async () => {
    for (let i = 0; i < RPM; i++) {
      await login({ 'X-Client-IP': `203.0.113.${i}` }, 'member@acme.test', 'wrong');
    }
    expect((await login({ 'X-Client-IP': '198.51.100.99' }, 'admin@acme.test', 'demo-admin')).status).toBe(429);
  });

  it('ignores it with a wrong machine token', async () => {
    const forged = (ip: string) => ({ 'X-Service-Token': 'x'.repeat(64), 'X-Client-IP': ip });
    for (let i = 0; i < RPM; i++) await login(forged(`203.0.113.${i}`), 'member@acme.test', 'wrong');
    expect((await login(forged('198.51.100.99'), 'admin@acme.test', 'demo-admin')).status).toBe(429);
  });

  it('ignores it from a module whose token is known but not granted login', async () => {
    const scoped = (ip: string) => ({ 'X-Service-Token': DIRECTORY_ONLY, 'X-Client-IP': ip });
    for (let i = 0; i < RPM; i++) await login(scoped(`203.0.113.${i}`), 'member@acme.test', 'wrong');
    expect((await login(scoped('198.51.100.99'), 'admin@acme.test', 'demo-admin')).status).toBe(429);
  });

  it('falls back to the socket address when the module sends no usable client address', async () => {
    for (let i = 0; i < RPM; i++) {
      await login({ 'X-Service-Token': SERVICE_TOKEN, 'X-Client-IP': 'not an address' }, 'member@acme.test', 'wrong');
    }
    expect((await login({ 'X-Service-Token': SERVICE_TOKEN }, 'admin@acme.test', 'demo-admin')).status).toBe(429);
  });
});
