/**
 * Who a real provider's sign-in may turn into.
 *
 * Accounts are linked by email and the authorize step's `org_slug` is chosen
 * by the caller. Before this, an unverified address linked into whatever
 * account carried it, and an unknown identity was created as `member` in any
 * organization named — so any provider account could join any tenant, or
 * become an existing person in it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import type { SessionConfig } from '../server/auth.js';
import type { FetchLike } from '../server/oauth.js';

const session: SessionConfig = { secret: 'test-secret', ttlHours: 12, secureCookie: false };
const google = {
  clientId: 'cid',
  clientSecret: 'secret',
  authorizeUrl: 'https://idp.example/auth',
  tokenUrl: 'https://idp.example/token',
  userInfoUrl: 'https://idp.example/userinfo',
  scope: 'openid email',
};

let db: Database.Database;
beforeEach(async () => {
  db = openDb(':memory:');
  await seed(db);
});

/** Sign in through a configured Google whose userinfo answers `claims`. */
async function signIn(claims: Record<string, unknown>, autoProvisionOrgs: string[] = []) {
  const doFetch: FetchLike = async (url) => ({
    ok: true,
    status: 200,
    json: async () => (url === google.tokenUrl ? { access_token: 'at' } : claims),
    text: async () => '',
  });
  const app = createApp({ db, session, oauth: { google }, fetch: doFetch, autoProvisionOrgs });
  const authorize = await request(app).get('/api/oauth/google/authorize?org_slug=acme').redirects(0);
  const state = new URL(authorize.headers['location'] as string).searchParams.get('state');
  return request(app).get(`/api/oauth/google/callback?state=${state}&code=c`).redirects(0);
}

const userCount = () => (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;

describe('signing in with a real provider', () => {
  it('does not link an existing account by an unverified address', async () => {
    const res = await signIn({ sub: 'x', email: 'owner@acme.test' });
    expect(res.status).toBe(403);
    expect(res.body.token).toBeUndefined();
  });

  it('links an existing account by a verified address, provisioning or not', async () => {
    const res = await signIn({ sub: 'x', email: 'Owner@acme.test', email_verified: true });
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('owner@acme.test');
  });

  it('refuses an unknown identity unless the organization opted into provisioning', async () => {
    const before = userCount();
    const refused = await signIn({ sub: 'x', email: 'stranger@else.test', email_verified: true });
    expect(refused.status).toBe(403);
    expect(userCount()).toBe(before);

    // Opted in for another organization only: still refused here.
    expect((await signIn({ sub: 'x', email: 'stranger@else.test', email_verified: true }, ['globex'])).status).toBe(403);
    expect(userCount()).toBe(before);

    const admitted = await signIn({ sub: 'x', email: 'stranger@else.test', email_verified: true }, ['acme']);
    expect(admitted.status).toBe(200);
    expect(admitted.body.user.email).toBe('stranger@else.test');
    expect(userCount()).toBe(before + 1);
  });
});
