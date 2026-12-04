import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { isAllowedRedirect, LOGIN_CODE_TTL_MS, STATE_TTL_MS } from '../server/oauth.js';
import type { SessionConfig } from '../server/auth.js';

/**
 * The OAuth entry points hand out sessions, so they are guarded on three
 * counts: the offline mock IdP must not be reachable in a deployment (it
 * resolves an identity with NO credential), a post-login redirect must not be
 * able to carry the token off-site, and a state nonce must not stay redeemable
 * forever.
 */

const session: SessionConfig = { secret: 'test-secret', ttlHours: 12, secureCookie: false };
const SELF = 'https://identity.example.com';

let db: Database.Database;

beforeEach(async () => {
  db = openDb(':memory:');
  await seed(db);
});

/** Authorize with a redirect target and follow the mock IdP to the callback. */
async function redirectedCallback(app: Express, redirectUri: string) {
  const authorize = await request(app)
    .get(`/api/oauth/google/authorize?org_slug=acme&redirect_uri=${encodeURIComponent(redirectUri)}`)
    .redirects(0);
  const q = new URLSearchParams((authorize.headers['location'] as string).split('?')[1]);
  return request(app).get(`/api/oauth/google/callback?state=${q.get('state')}&code=${q.get('code')}`).redirects(0);
}

const loginCodeOf = (location: string): string => new URL(location, 'http://x').searchParams.get('login_code')!;

const appWith = (opts: Parameters<typeof createApp>[0] extends infer T ? Partial<T> : never): Express =>
  createApp({ db, session, selfBaseUrl: SELF, allowMockIdp: true, ...opts });

describe('mock IdP', () => {
  it('is refused when disabled, for both authorize and callback', async () => {
    const app = appWith({ allowMockIdp: false });
    const authorize = await request(app).get('/api/oauth/google/authorize?org_slug=acme').redirects(0);
    expect(authorize.status).toBe(501);
    // And no state was minted, so the callback has nothing to redeem either.
    expect((db.prepare('SELECT COUNT(*) AS n FROM oauth_states').get() as { n: number }).n).toBe(0);
  });

  it('works only when explicitly enabled', async () => {
    const app = appWith({ allowMockIdp: true });
    const authorize = await request(app).get('/api/oauth/google/authorize?org_slug=acme').redirects(0);
    expect(authorize.status).toBe(302);
  });
});

describe('redirect_uri allowlist', () => {
  it('refuses an off-site redirect target', async () => {
    const app = appWith({});
    const res = await request(app)
      .get('/api/oauth/google/authorize?org_slug=acme&redirect_uri=https://evil.example/steal')
      .redirects(0);
    expect(res.status).toBe(422);
  });

  it('accepts a same-site path and hands a login code — never the token — back to it', async () => {
    const app = appWith({});
    const callback = await redirectedCallback(app, '/app/landing');
    expect(callback.status).toBe(302);
    expect(callback.headers['location']).toMatch(/^\/app\/landing\?login_code=[\w-]{43}$/);
    expect(callback.headers['location']).not.toMatch(/token=|mfa_ticket=/);
  });

  it('accepts an explicitly allowlisted origin', async () => {
    const app = appWith({ redirectAllowlist: ['https://portal.example.com'] });
    const res = await request(app)
      .get('/api/oauth/google/authorize?org_slug=acme&redirect_uri=https://portal.example.com/after-login')
      .redirects(0);
    expect(res.status).toBe(302);
  });

  it('classifies redirect targets', () => {
    const allow = ['https://portal.example.com'];
    expect(isAllowedRedirect('/back', allow, SELF)).toBe(true);
    expect(isAllowedRedirect(`${SELF}/anything`, allow, SELF)).toBe(true);
    expect(isAllowedRedirect('https://portal.example.com/x', allow, SELF)).toBe(true);
    // Protocol-relative URLs are absolute URLs wearing a path's clothes.
    expect(isAllowedRedirect('//evil.example/x', allow, SELF)).toBe(false);
    expect(isAllowedRedirect('https://evil.example', allow, SELF)).toBe(false);
    expect(isAllowedRedirect('javascript:alert(1)', allow, SELF)).toBe(false);
    // A near-miss host must not pass on a prefix comparison.
    expect(isAllowedRedirect('https://portal.example.com.evil.test/x', allow, SELF)).toBe(false);
  });
});

describe('OAuth state lifetime', () => {
  it('refuses a state older than the TTL and clears it', async () => {
    let clock = Date.parse('2026-01-01T00:00:00Z');
    const app = createApp({ db, session, selfBaseUrl: SELF, allowMockIdp: true, now: () => clock });
    const authorize = await request(app).get('/api/oauth/google/authorize?org_slug=acme').redirects(0);
    const q = new URLSearchParams((authorize.headers['location'] as string).split('?')[1]);

    clock += STATE_TTL_MS + 1_000;
    const callback = await request(app)
      .get(`/api/oauth/google/callback?state=${q.get('state')}&code=${q.get('code')}`)
      .redirects(0);
    expect(callback.status).toBe(400);
    expect((db.prepare('SELECT COUNT(*) AS n FROM oauth_states').get() as { n: number }).n).toBe(0);
  });
});

describe('the login code a redirect carries', () => {
  it('is exchanged once, server-side, for the session', async () => {
    const app = appWith({});
    const code = loginCodeOf((await redirectedCallback(app, '/app/landing')).headers['location'] as string);
    const exchanged = await request(app).post('/api/oauth/exchange').send({ login_code: code });
    expect(exchanged.status).toBe(200);
    expect(exchanged.body.user.email).toMatch(/@mock\.local$/);
    const verdict = await request(app).post('/api/tokens/verify').send({ token: exchanged.body.token });
    expect(verdict.body.valid).toBe(true);
    // Spent: a second exchange — a replay from a log or a history entry — gets nothing.
    const again = await request(app).post('/api/oauth/exchange').send({ login_code: code });
    expect(again.status).toBe(401);
  });

  it('is stored only as a hash', async () => {
    const app = appWith({});
    const code = loginCodeOf((await redirectedCallback(app, '/app/landing')).headers['location'] as string);
    const rows = db.prepare('SELECT * FROM login_codes').all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(code);
  });

  it('dies after a minute', async () => {
    let clock = Date.parse('2026-01-01T00:00:00Z');
    const app = appWith({ now: () => clock });
    const code = loginCodeOf((await redirectedCallback(app, '/app/landing')).headers['location'] as string);
    clock += LOGIN_CODE_TTL_MS + 1;
    expect((await request(app).post('/api/oauth/exchange').send({ login_code: code })).status).toBe(401);
  });

  it('dies with a revocation in that minute', async () => {
    const app = appWith({});
    const code = loginCodeOf((await redirectedCallback(app, '/app/landing')).headers['location'] as string);
    db.prepare('UPDATE users SET token_version = token_version + 1').run();
    expect((await request(app).post('/api/oauth/exchange').send({ login_code: code })).status).toBe(401);
  });

  it('refuses what is not a code', async () => {
    const app = appWith({});
    for (const login_code of [undefined, '', 42, 'x'.repeat(43), 'x'.repeat(500)]) {
      expect((await request(app).post('/api/oauth/exchange').send({ login_code })).status).toBe(401);
    }
  });

  it('yields the half-way ticket, not a session, for an account that owes a second factor', async () => {
    const app = appWith({});
    await redirectedCallback(app, '/app/landing'); // provisions the account
    db.prepare("UPDATE organizations SET mfa_required = 1 WHERE slug = 'acme'").run();
    const callback = await redirectedCallback(app, '/app/landing');
    expect(callback.headers['location']).not.toMatch(/mfa_ticket=/);
    const exchanged = await request(app)
      .post('/api/oauth/exchange')
      .send({ login_code: loginCodeOf(callback.headers['location'] as string) });
    expect(exchanged.status).toBe(200);
    expect(exchanged.body.token).toBeUndefined();
    expect(exchanged.body.mfa_required).toBe(true);
    const step = await request(app).post('/api/login/mfa').send({ mfa_ticket: exchanged.body.mfa_ticket });
    expect(step.body.details).toEqual([{ field: 'otp', message: 'must be set up' }]);
  });
});
