import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import type { SessionConfig } from '../server/auth.js';
import { mintMfaTicket } from '../server/mfa.js';
import type { UserRow } from '../server/identity.js';
import { base32Decode, hotp, stepAt } from '../server/totp.js';
import { DEFAULT_SECOND_FACTOR_LIMITS } from '../server/throttle.js';

/**
 * What the per-account backoff does not stop on its own (server/throttle.ts
 * `AttemptGuard`): many guesses at one account fired at once, and a stolen
 * password followed by guesses at the six digits.
 */

const session: SessionConfig = { secret: 'test-secret', ttlHours: 12, secureCookie: false };
const ORG = 'acme';
const EMAIL = 'member@acme.test';
const PASSWORD = 'demo-member';

let db: Database.Database;
let clock: number;

beforeEach(async () => {
  db = openDb(':memory:');
  await seed(db);
  clock = Date.parse('2026-11-07T09:00:00Z');
});

const codeFor = (secret: string, offset = 0): string => hotp(base32Decode(secret), stepAt(clock) + offset);

/** A wrong code for `secret` right now, whatever the right one happens to be. */
const wrongFor = (secret: string): string => {
  const right = new Set([-1, 0, 1].map((o) => codeFor(secret, o)));
  for (let n = 0; ; n++) {
    const candidate = String(n).padStart(6, '0');
    if (!right.has(candidate)) return candidate;
  }
};

const signIn = (app: Express, extra: Record<string, unknown> = {}) =>
  request(app).post('/api/login').send({ org_slug: ORG, email: EMAIL, password: PASSWORD, ...extra });

async function enrol(app: Express): Promise<string> {
  const token = (await signIn(app)).body.token as string;
  const setup = await request(app).post('/api/me/mfa/totp/setup').set('Authorization', `Bearer ${token}`).send({ current_password: PASSWORD });
  const secret = setup.body.secret as string;
  const confirm = await request(app).post('/api/me/mfa/totp/confirm').set('Authorization', `Bearer ${token}`).send({ otp: codeFor(secret) });
  expect(confirm.status).toBe(200);
  clock += 30_000;
  return secret;
}

const member = (): UserRow => db.prepare('SELECT * FROM users WHERE email = ?').get(EMAIL) as UserRow;

/** An app whose FIRST backoff wait lasts until `release()`; later waits are instant. */
function heldApp() {
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const inSleep = new Promise<void>((resolve) => (entered = resolve));
  let calls = 0;
  const app = createApp({
    db,
    session,
    now: () => clock,
    throttle: { threshold: 0, baseMs: 1, maxMs: 1, windowMs: 60_000 },
    sleep: () => {
      calls += 1;
      if (calls > 1) return Promise.resolve();
      entered();
      return new Promise<void>((resolve) => (release = resolve));
    },
  });
  return { app, inSleep, release: () => release() };
}

describe('one attempt in flight per account', () => {
  it('refuses a second concurrent attempt at the same account with 429, and only that', async () => {
    // Every attempt waits (threshold 0); the first one's wait is held open
    // until released, so it is provably still running when the others arrive.
    const { app, inSleep, release } = heldApp();

    const first = signIn(app, { password: 'wrong-guess' }).then((r) => r);
    await inSleep;
    const second = await signIn(app, { password: 'another-guess' });
    expect(second.status).toBe(429);
    expect(second.headers['retry-after']).toBe('1');
    // The key is the account, so the email's spelling does not open a second slot.
    const shouted = await signIn(app, { email: EMAIL.toUpperCase(), password: 'x' });
    expect(shouted.status).toBe(429);

    release();
    expect((await first).status).toBe(401);
    // The slot is free again once the first one finished — failed or not.
    expect((await signIn(app)).status).toBe(200);
  });

  it('does not hold up a different account', async () => {
    const { app, inSleep, release } = heldApp();
    const first = signIn(app, { password: 'wrong' }).then((r) => r);
    await inSleep;
    const other = await request(app).post('/api/login').send({ org_slug: ORG, email: 'admin@acme.test', password: 'demo-admin' });
    expect(other.status).toBe(200);
    release();
    expect((await first).status).toBe(401);
  });
});

describe('wrong second-factor codes', () => {
  const plainApp = () => createApp({ db, session, now: () => clock, sleep: async () => {} });

  it(`voids an MFA ticket after ${DEFAULT_SECOND_FACTOR_LIMITS.perTicket} wrong codes, even for the right one after`, async () => {
    const app = plainApp();
    const secret = await enrol(app);
    const ticket = mintMfaTicket(session, member(), clock);
    for (let i = 0; i < DEFAULT_SECOND_FACTOR_LIMITS.perTicket; i++) {
      const res = await request(app).post('/api/login/mfa').send({ mfa_ticket: ticket, otp: wrongFor(secret) });
      expect(res.status).toBe(401);
      expect(res.body.details).toEqual([{ field: 'otp', message: 'is invalid' }]);
    }
    const spent = await request(app).post('/api/login/mfa').send({ mfa_ticket: ticket, otp: codeFor(secret) });
    expect(spent.status).toBe(401);
    expect(spent.body.error).toBe('Invalid or expired sign-in ticket');
    // Starting over with the first factor gets a new ticket, which works.
    clock += 1;
    const fresh = mintMfaTicket(session, member(), clock);
    expect((await request(app).post('/api/login/mfa').send({ mfa_ticket: fresh, otp: codeFor(secret) })).status).toBe(200);
  });

  it(`locks the account's second factor after ${DEFAULT_SECOND_FACTOR_LIMITS.perAccount} wrong codes in the window, with Retry-After`, async () => {
    const app = plainApp();
    const secret = await enrol(app);
    for (let i = 0; i < DEFAULT_SECOND_FACTOR_LIMITS.perAccount; i++) {
      expect((await signIn(app, { otp: wrongFor(secret) })).status).toBe(401);
    }
    // Even the right code is refused now — a password is not enough to keep guessing.
    const locked = await signIn(app, { otp: codeFor(secret) });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(locked.headers['retry-after'])).toBeLessThanOrEqual(DEFAULT_SECOND_FACTOR_LIMITS.windowMs / 1000);
    // Fresh tickets do not reset it: the count is the account's, not the ticket's.
    const ticket = mintMfaTicket(session, member(), clock);
    expect((await request(app).post('/api/login/mfa').send({ mfa_ticket: ticket, otp: codeFor(secret) })).status).toBe(429);
    // A wrong password learns nothing about the lock: it is the usual 401.
    expect((await signIn(app, { password: 'not-it', otp: codeFor(secret) })).status).toBe(401);

    clock += DEFAULT_SECOND_FACTOR_LIMITS.windowMs + 30_000;
    expect((await signIn(app, { otp: codeFor(secret) })).status).toBe(200);
  });

  it('counts tickets and password sign-ins against the same account budget', async () => {
    const app = plainApp();
    const secret = await enrol(app);
    const half = DEFAULT_SECOND_FACTOR_LIMITS.perAccount / 2;
    for (let i = 0; i < half; i++) expect((await signIn(app, { otp: wrongFor(secret) })).status).toBe(401);
    for (let t = 0; t < half; t++) {
      clock += 1; // a distinct ticket each time
      const ticket = mintMfaTicket(session, member(), clock);
      expect((await request(app).post('/api/login/mfa').send({ mfa_ticket: ticket, otp: wrongFor(secret) })).status).toBe(401);
    }
    expect((await signIn(app, { otp: codeFor(secret) })).status).toBe(429);
  });

  it('starts the count over once a code holds', async () => {
    const app = plainApp();
    const secret = await enrol(app);
    for (let i = 0; i < DEFAULT_SECOND_FACTOR_LIMITS.perAccount - 1; i++) await signIn(app, { otp: wrongFor(secret) });
    expect((await signIn(app, { otp: codeFor(secret) })).status).toBe(200);
    clock += 30_000;
    for (let i = 0; i < DEFAULT_SECOND_FACTOR_LIMITS.perAccount - 1; i++) await signIn(app, { otp: wrongFor(secret) });
    expect((await signIn(app, { otp: codeFor(secret) })).status).toBe(200);
  });
});
