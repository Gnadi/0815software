import { createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { ACCESS_LEVELS, type AccessLevel } from '@0815software/platform-clients';
import { ACCESS_RULES, MODULE_SLUG } from '../server/access.js';
import { COOKIE_NAME, createToken, readToken, requireAuth, type AuthConfig } from '../server/auth.js';
import { buildLoginVerifier, deviceOf, secondFactorAnswer } from '../server/sso.js';

/**
 * Access levels: what a signed-in person may do here, and the one place that
 * enforces it.
 *
 * Byte-identical in every module with a staff login. What differs between them
 * is `server/access.ts` — the rules — and this suite reads them rather than
 * restating them, so it proves each module's own policy without being edited
 * per module.
 */

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-password',
  secret: 'test-secret',
  ttlHours: 1,
  secureCookie: false,
};

const cookieFor = (access: AccessLevel): string => `${COOKIE_NAME}=${createToken(auth, 'ada@example', Date.now(), access)}`;

/** The session gate in front of a stand-in for every route: past it is 204. */
function gated(): express.Express {
  const app = express();
  app.use('/api', requireAuth(auth));
  app.use((_req, res) => {
    res.status(204).end();
  });
  return app;
}

/** A rule's path with every `:param` filled in. */
const concrete = (path: string): string => path.replace(/:[^/]+/g, '1');

const send = (app: express.Express, method: string, path: string, cookie: string) =>
  request(app)[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'](path).set('Cookie', cookie);

describe('the session token carries the level', () => {
  it('round-trips every level, and an omitted one is the local admin’s', () => {
    for (const access of ACCESS_LEVELS) {
      expect(readToken(auth, createToken(auth, 'ada@example', Date.now(), access))).toEqual({ actor: 'ada@example', access });
    }
    expect(readToken(auth, createToken(auth))).toEqual({ actor: 'admin', access: 'manage' });
  });

  it('cannot be raised by editing the token', () => {
    const [expiry, actor, , mac] = createToken(auth, 'ada@example', Date.now(), 'view').split('.');
    expect(readToken(auth, [expiry, actor, 'manage', mac].join('.'))).toBeNull();
    // Nor by dropping the level to look like the older, admin-only format.
    expect(readToken(auth, [expiry, actor, mac].join('.'))).toBeNull();
  });

  it('is MACed in a domain of its own: an HMAC of the same text under the same secret is no session', () => {
    // Handoff tickets and the links in server/tokens.ts are signed with this
    // SESSION_SECRET too. Only the `session.` domain keeps one of them — or
    // anything else that HMACs attacker-chosen text with it — from being a
    // valid session for whatever that text says.
    const payload = `${Date.now() + 60_000}.${Buffer.from('ada@example').toString('base64url')}.manage`;
    const mac = (text: string) => createHmac('sha256', auth.secret).update(text).digest('hex');
    expect(readToken(auth, `${payload}.${mac(payload)}`)).toBeNull();
    expect(readToken(auth, `${payload}.${mac(`handoff.${payload}`)}`)).toBeNull();
    expect(readToken(auth, `${payload}.${mac(`session.${payload}`)}`)).toEqual({ actor: 'ada@example', access: 'manage' });
  });
});

describe('the gate', () => {
  it('lets view read and nothing more', async () => {
    const app = gated();
    await send(app, 'GET', '/api/anything', cookieFor('view')).expect(204);
    const write = await send(app, 'POST', '/api/anything', cookieFor('view')).expect(403);
    expect(write.body).toEqual({ error: 'Insufficient access', required: 'edit', access: 'view' });
  });

  it('lets edit write by default', async () => {
    const app = gated();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await send(app, method, '/api/anything', cookieFor('edit')).expect(204);
    }
  });

  it('never refuses signing out', async () => {
    await send(gated(), 'POST', '/api/logout', cookieFor('view')).expect(204);
  });

  it('applies every rule in server/access.ts', async () => {
    const app = gated();
    for (const rule of ACCESS_RULES) {
      const path = concrete(rule.path);
      await send(app, rule.method, path, cookieFor(rule.access)).expect(204);
      const below = ACCESS_LEVELS[ACCESS_LEVELS.indexOf(rule.access) - 1];
      if (below) await send(app, rule.method, path, cookieFor(below)).expect(403);
    }
  });

  it('holds a rule whatever the letter case, since Express routes ignore it', async () => {
    const app = gated();
    for (const rule of ACCESS_RULES) {
      const below = ACCESS_LEVELS[ACCESS_LEVELS.indexOf(rule.access) - 1];
      if (below) await send(app, rule.method, concrete(rule.path).toUpperCase(), cookieFor(below)).expect(403);
    }
  });

  it('still answers 401, not 403, without a session', async () => {
    await request(gated()).get('/api/anything').expect(401);
  });
});

describe('a write from another site’s page', () => {
  const SHELL = 'https://workspace.example';
  const app = (): express.Express => {
    const a = express();
    a.use('/api', requireAuth(auth, { allowedOrigins: [SHELL] }));
    a.use((_req, res) => {
      res.status(204).end();
    });
    return a;
  };
  const write = (headers: Record<string, string>) => {
    const req = send(app(), 'POST', '/api/anything', cookieFor('manage')).set('Host', 'module.example');
    for (const [name, value] of Object.entries(headers)) req.set(name, value);
    return req;
  };

  it('is refused, whatever the level, when the browser names another origin', async () => {
    for (const origin of ['https://evil.example', 'https://other.module.example', 'null', 'not a url']) {
      const res = await write({ Origin: origin }).expect(403);
      expect(res.body).toEqual({ error: 'Cross-site request refused' });
    }
    // A sibling module of the same stack is the same SITE, so SameSite=Lax
    // sends the cookie — only the origin check stops it.
    await write({ 'Sec-Fetch-Site': 'same-site' }).expect(403);
    await write({ 'Sec-Fetch-Site': 'cross-site' }).expect(403);
  });

  it('passes from this origin, a configured one, and a caller that is not a browser', async () => {
    await write({ Origin: 'https://module.example' }).expect(204);
    // Scheme is not compared: TLS ends at the proxy in front of the module.
    await write({ Origin: 'http://module.example' }).expect(204);
    await write({ Origin: SHELL }).expect(204);
    await write({ 'Sec-Fetch-Site': 'same-origin' }).expect(204);
    await write({}).expect(204);
  });

  it('never stands in the way of a read, nor turns a missing session into anything but 401', async () => {
    await send(app(), 'GET', '/api/anything', cookieFor('view')).set('Origin', 'https://evil.example').expect(204);
    await request(app()).post('/api/anything').set('Origin', 'https://evil.example').expect(401);
  });
});

describe('server/access.ts', () => {
  it('names only routes this module actually has', () => {
    const app = readFileSync(new URL('../server/app.ts', import.meta.url), 'utf8');
    // A shell mounts its account routes from server/account.ts, under /api.
    const accountFile = new URL('../server/account.ts', import.meta.url);
    const account = existsSync(accountFile) ? readFileSync(accountFile, 'utf8') : '';
    for (const rule of ACCESS_RULES) {
      const method = rule.method.toLowerCase();
      const mounted = account.includes(`router.${method}(\n    '${rule.path.replace(/^\/api/, '')}'`) ||
        account.includes(`router.${method}('${rule.path.replace(/^\/api/, '')}'`);
      expect(mounted || app.includes(`app.${method}('${rule.path}'`), `${rule.method} ${rule.path}`).toBe(true);
    }
  });

  it('uses this module’s registry slug', () => {
    const registry = JSON.parse(readFileSync(new URL('../../registry.json', import.meta.url), 'utf8')) as {
      modules: { id: string; slug: string }[];
    };
    const here = new URL('..', import.meta.url).pathname.split('/').filter(Boolean).pop();
    expect(registry.modules.find((m) => m.id === here)?.slug).toBe(MODULE_SLUG);
  });
});

describe('an SSO login gets the level PS-01 grants', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A PS-01 that knows one user, holding `permissions`. */
  function identity(permissions: string[]) {
    vi.stubGlobal('fetch', async (url: string | URL) => {
      const path = new URL(String(url)).pathname;
      const body =
        path === '/api/login'
          ? { token: 'ps01-token', user: { id: 1, email: 'ada@example' } }
          : { valid: true, permissions };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    return buildLoginVerifier({ identityUrl: 'http://identity.test', identityOrg: 'acme' });
  }

  it('platform:admin manages, as it always did', async () => {
    const outcome = await identity(['platform:admin'])('ada@example', 'pw');
    expect(outcome).toMatchObject({ ok: true, actor: 'ada@example', access: 'manage' });
  });

  it('a module grant gives exactly its level', async () => {
    const outcome = await identity([`module:${MODULE_SLUG}:view`])('ada@example', 'pw');
    expect(outcome).toMatchObject({ ok: true, access: 'view' });
  });

  it('no grant on this module is a rejected login', async () => {
    const outcome = await identity(['org:read', 'module:some-other-module:manage'])('ada@example', 'pw');
    expect(outcome).toEqual({ ok: false, reason: 'rejected' });
  });
});

describe('an SSO login with a second factor', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A PS-01 whose one user has a second factor; the right code is 123456. */
  function identityWithFactor() {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (url: string | URL, init?: { body?: string }) => {
      const path = new URL(String(url)).pathname;
      const reply = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
      if (path !== '/api/login') return reply(200, { valid: true, permissions: ['platform:admin'] });
      const req = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
      sent.push(req);
      if (req.otp === undefined) {
        return reply(401, { error: 'A second factor is required', details: [{ field: 'otp', message: 'is required' }] });
      }
      if (req.otp !== '123456') return reply(401, { error: 'Invalid code', details: [{ field: 'otp', message: 'is invalid' }] });
      return reply(200, { token: 'ps01-token', user: { id: 1, email: 'ada@example' } });
    });
    return { verify: buildLoginVerifier({ identityUrl: 'http://identity.test', identityOrg: 'acme' }), sent };
  }

  it('asks for the code when PS-01 does — not "wrong password"', async () => {
    const { verify } = identityWithFactor();
    expect(await verify('ada@example', 'pw')).toEqual({ ok: false, reason: 'otp_required', setup: null });
  });

  it('says the code was wrong, and lets the right one in', async () => {
    const { verify, sent } = identityWithFactor();
    expect(await verify('ada@example', 'pw', '000000')).toEqual({ ok: false, reason: 'otp_invalid', setup: null });
    expect(await verify('ada@example', 'pw', ' 123456 ')).toMatchObject({ ok: true, access: 'manage' });
    // Carried across as typed (trimmed), never invented: a blank code is no code.
    expect(sent.map((b) => b.otp)).toEqual(['000000', '123456']);
    await verify('ada@example', 'pw', '   ');
    expect(sent[2]).not.toHaveProperty('otp');
  });
});

describe('an SSO login in an organization that requires a second factor', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('carries the setup (QR content) out, and the recovery codes once it is done', async () => {
    const setup = { secret: 'JBSWY3DPEHPK3PXP', otpauth_uri: 'otpauth://totp/Acme:ada?secret=JBSWY3DPEHPK3PXP' };
    vi.stubGlobal('fetch', async (url: string | URL, init?: { body?: string }) => {
      const path = new URL(String(url)).pathname;
      const reply = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
      if (path !== '/api/login') return reply(200, { valid: true, permissions: ['platform:admin'] });
      const req = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
      expect(req.device).toEqual({ user_agent: 'Phone/1.0', ip: '203.0.113.7' });
      if (req.otp === undefined) {
        return reply(401, { error: 'Set up', details: [{ field: 'otp', message: 'must be set up' }], mfa_setup: setup });
      }
      return reply(200, { token: 't', user: { id: 1, email: 'ada@example' }, recovery_codes: ['aaaaa-bbbbb'] });
    });
    const verify = buildLoginVerifier({ identityUrl: 'http://identity.test', identityOrg: 'acme' });
    const device = { user_agent: 'Phone/1.0', ip: '203.0.113.7' };
    expect(await verify('ada@example', 'pw', undefined, device)).toEqual({ ok: false, reason: 'otp_setup', setup });
    expect(await verify('ada@example', 'pw', '123456', device)).toMatchObject({ ok: true, recoveryCodes: ['aaaaa-bbbbb'] });
  });

  it('answers a form in the one shape it reads', () => {
    const setup = { secret: 'S', otpauth_uri: 'otpauth://totp/x?secret=S' };
    expect(secondFactorAnswer({ reason: 'otp_setup', setup })).toEqual({
      error: 'Set up two-factor sign-in to continue',
      details: [{ field: 'otp', message: 'must be set up', setup }],
    });
    expect(secondFactorAnswer({ reason: 'otp_required' }).details).toEqual([{ field: 'otp', message: 'is required' }]);
    expect(secondFactorAnswer({ reason: 'otp_invalid', setup: null }).details).toEqual([{ field: 'otp', message: 'is invalid' }]);
    expect(deviceOf({ headers: { 'user-agent': 'UA' }, ip: '1.2.3.4' })).toEqual({ user_agent: 'UA', ip: '1.2.3.4' });
  });
});
