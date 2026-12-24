import { createHmac } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { ACCESS_LEVELS, type AccessLevel } from '@0815software/platform-clients';
import { ACCESS_RULES, MODULE_SLUG } from '../server/access.js';
import {
  COOKIE_NAME,
  endSession,
  openSessions,
  readToken,
  requireAuth,
  sessionRoutes,
  type AuthConfig,
  type SessionCheck,
  type SessionLink,
  type SessionVerdict,
} from '../server/auth.js';
import { buildLoginVerifier, buildSessionCheck, deviceOf, secondFactorAnswer } from '../server/sso.js';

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
  revalidateSeconds: 60,
  revalidateGraceSeconds: 300,
};

const sessions = openSessions(new Database(':memory:'), auth);

const cookieFor = (access: AccessLevel, actor = 'ada@example'): string => `${COOKIE_NAME}=${sessions.create(actor, access)}`;

/** The session gate in front of a stand-in for every route: past it is 204. */
function gated(store = sessions): express.Express {
  const app = express();
  app.use(express.json());
  app.use('/api', requireAuth(store));
  app.use('/api', sessionRoutes(store));
  app.post('/api/logout', (_req, res) => {
    endSession(store, res);
    res.json({ ok: true });
  });
  app.use((_req, res) => {
    res.status(204).end();
  });
  return app;
}

/** A rule's path with every `:param` filled in. */
const concrete = (path: string): string => path.replace(/:[^/]+/g, '1');

const send = (app: express.Express, method: string, path: string, cookie: string) =>
  request(app)[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'](path).set('Cookie', cookie);

describe('the session token names a session row', () => {
  it('carries every level, read back from the row', async () => {
    for (const access of ACCESS_LEVELS) {
      expect(await sessions.read(sessions.create('ada@example', access))).toMatchObject({ actor: 'ada@example', access });
    }
  });

  it('cannot be pointed at another session by editing it', async () => {
    const mine = sessions.create('ada@example', 'view');
    const theirs = sessions.create('boss@example', 'manage');
    const [expiry, , mac] = mine.split('.');
    expect(await sessions.read([expiry, theirs.split('.')[1], mac].join('.'))).toBeNull();
    // Nor do the older shapes, which carried actor and level in the token.
    const old = `${Date.now() + 60_000}.${Buffer.from('ada@example').toString('base64url')}.manage`;
    const mac2 = createHmac('sha256', auth.secret).update(`session.${old}`).digest('hex');
    expect(readToken(auth, `${old}.${mac2}`)).toBeNull();
  });

  it('is MACed in a domain of its own: an HMAC of the same text under the same secret is no session', async () => {
    // Handoff tickets and the links in server/tokens.ts are signed with this
    // SESSION_SECRET too. Only the `session.` domain keeps one of them — or
    // anything else that HMACs attacker-chosen text with it — from being a
    // valid session for whatever that text says.
    const [expiry, id] = sessions.create('ada@example', 'manage').split('.');
    const payload = `${expiry}.${id}`;
    const mac = (text: string) => createHmac('sha256', auth.secret).update(text).digest('hex');
    expect(readToken(auth, `${payload}.${mac(payload)}`)).toBeNull();
    expect(readToken(auth, `${payload}.${mac(`handoff.${payload}`)}`)).toBeNull();
    expect(await sessions.read(`${payload}.${mac(`session.${payload}`)}`)).toMatchObject({ actor: 'ada@example', access: 'manage' });
  });

  it('is a 401 when the id is unknown here — a token signed for a session that does not exist', async () => {
    const payload = `${Date.now() + 60_000}.${'A'.repeat(22)}`;
    const forged = `${payload}.${createHmac('sha256', auth.secret).update(`session.${payload}`).digest('hex')}`;
    await send(gated(), 'GET', '/api/anything', `${COOKIE_NAME}=${forged}`).expect(401);
  });
});

describe('ending sessions', () => {
  it('signing out revokes the session: the same cookie, replayed, is a 401', async () => {
    const app = gated();
    const cookie = cookieFor('edit');
    await send(app, 'GET', '/api/anything', cookie).expect(204);
    const out = await send(app, 'POST', '/api/logout', cookie).expect(200);
    expect(out.headers['set-cookie']![0]).toMatch(/Max-Age=0/);
    await send(app, 'GET', '/api/anything', cookie).expect(401);
  });

  it('signs a person out everywhere, and nobody else', async () => {
    const app = gated();
    const phone = cookieFor('view', 'everywhere@example');
    const laptop = cookieFor('view', 'everywhere@example');
    const colleague = cookieFor('view', 'colleague@example');
    const res = await send(app, 'POST', '/api/sessions/sign-out-everywhere', phone).expect(200);
    expect(res.body).toMatchObject({ revoked: 2 });
    await send(app, 'GET', '/api/anything', laptop).expect(401);
    await send(app, 'GET', '/api/anything', colleague).expect(204);
  });

  it('lets a manager see who is signed in and end someone else’s sessions — and nobody below manage', async () => {
    const app = gated();
    const target = cookieFor('edit', 'leaver@example');
    await send(app, 'POST', '/api/sessions/revoke', cookieFor('edit')).send({ actor: 'leaver@example' }).expect(403);
    await send(app, 'GET', '/api/sessions', cookieFor('edit')).expect(403);
    const list = await send(app, 'GET', '/api/sessions', cookieFor('manage', 'boss@example')).expect(200);
    expect(list.body.sessions).toContainEqual(expect.objectContaining({ actor: 'leaver@example', access: 'edit' }));
    expect(JSON.stringify(list.body)).not.toMatch(/"id"/);
    await send(app, 'POST', '/api/sessions/revoke', cookieFor('manage', 'boss@example')).send({}).expect(422);
    const res = await send(app, 'POST', '/api/sessions/revoke', cookieFor('manage', 'boss@example'))
      .send({ actor: 'leaver@example' })
      .expect(200);
    expect(res.body.revoked).toBeGreaterThanOrEqual(1);
    await send(app, 'GET', '/api/anything', target).expect(401);
  });

  it('forgets expired rows', async () => {
    const db = new Database(':memory:');
    let now = 1_000_000;
    const store = openSessions(db, auth, null, () => now);
    store.create('ada@example', 'view');
    now += auth.ttlHours * 3600_000 + 120_000;
    store.create('ada@example', 'view');
    expect((db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(1);
  });
});

describe('a session PS-01 is asked about again', () => {
  /** A PS-01 stand-in whose answer the test changes, and a clock it moves. */
  function world() {
    let answer: SessionVerdict = { status: 'valid', access: 'edit' };
    const asked: SessionLink[] = [];
    const check: SessionCheck = async (link) => {
      asked.push(link);
      return answer;
    };
    let now = 5_000_000;
    const store = openSessions(new Database(':memory:'), auth, check, () => now);
    const token = store.create('ada@example', 'edit', { kind: 'token', token: 'ps01-token' });
    return {
      store,
      token,
      asked,
      set: (v: SessionVerdict) => (answer = v),
      tick: (seconds: number) => (now += seconds * 1000),
    };
  }

  it('asks at most once per window, carrying the PS-01 token it was born with', async () => {
    const w = world();
    expect(await w.store.read(w.token)).toMatchObject({ access: 'edit' });
    w.tick(30);
    await w.store.read(w.token);
    expect(w.asked).toEqual([]);
    w.tick(31);
    await w.store.read(w.token);
    expect(w.asked).toEqual([{ kind: 'token', token: 'ps01-token' }]);
  });

  it('ends the session within the window once PS-01 says the person is disabled', async () => {
    const w = world();
    w.set({ status: 'ended' });
    w.tick(59);
    expect(await w.store.read(w.token)).not.toBeNull();
    w.tick(1);
    expect(await w.store.read(w.token)).toBeNull();
    // For good: PS-01 changing its mind does not bring a revoked row back.
    w.set({ status: 'valid', access: 'edit' });
    w.tick(120);
    expect(await w.store.read(w.token)).toBeNull();
  });

  it('ends a session started before the person’s sessions were ended in PS-01, not one started since', async () => {
    const w = world();
    w.tick(60);
    // A password changed one second before this session began…
    w.set({ status: 'valid', access: 'edit', signedOutAt: 5_000_000 - 1_000 });
    expect(await w.store.read(w.token)).not.toBeNull();
    // …and one changed after.
    w.tick(60);
    w.set({ status: 'valid', access: 'edit', signedOutAt: 5_000_001 });
    expect(await w.store.read(w.token)).toBeNull();
  });

  it('lowers the level when the grant is lowered, and never raises it past where it started', async () => {
    const w = world();
    w.set({ status: 'valid', access: 'view' });
    w.tick(60);
    expect(await w.store.read(w.token)).toMatchObject({ access: 'view' });
    w.set({ status: 'valid', access: 'manage' });
    w.tick(60);
    expect(await w.store.read(w.token)).toMatchObject({ access: 'edit' });
  });

  it('keeps the session while PS-01 is down, until the grace period runs out — then 401 until it answers', async () => {
    const w = world();
    w.set({ status: 'unreachable' });
    w.tick(60);
    expect(await w.store.read(w.token)).toMatchObject({ access: 'edit' });
    w.tick(240);
    expect(await w.store.read(w.token)).not.toBeNull();
    w.tick(1);
    expect(await w.store.read(w.token)).toBeNull();
    w.set({ status: 'valid', access: 'edit' });
    expect(await w.store.read(w.token)).toMatchObject({ access: 'edit' });
  });

  it('through the gate: a disabled person is refused, a lowered one is held to the new level', async () => {
    const w = world();
    const app = gated(w.store);
    const cookie = `${COOKIE_NAME}=${w.token}`;
    await send(app, 'POST', '/api/anything', cookie).expect(204);
    w.set({ status: 'valid', access: 'view' });
    w.tick(60);
    await send(app, 'POST', '/api/anything', cookie).expect(403);
    w.set({ status: 'ended' });
    w.tick(60);
    await send(app, 'GET', '/api/anything', cookie).expect(401);
  });

  it('keeps the PS-01 token encrypted at rest', () => {
    const db = new Database(':memory:');
    openSessions(db, auth, async () => ({ status: 'ended' })).create('ada@example', 'view', { kind: 'token', token: 'ps01-secret-token' });
    const row = db.prepare('SELECT link_data FROM sessions').get() as { link_data: string };
    expect(row.link_data).not.toContain('ps01-secret-token');
  });
});

describe('buildSessionCheck, against PS-01', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function identity(reply: (path: string, query: URLSearchParams, body: Record<string, unknown>) => Response) {
    vi.stubGlobal('fetch', async (url: string | URL, init?: { body?: string }) => {
      const u = new URL(String(url));
      return reply(u.pathname, u.searchParams, JSON.parse(init?.body ?? '{}') as Record<string, unknown>);
    });
    return buildSessionCheck({ identityUrl: 'http://identity.test', identityOrg: 'acme' }, 'machine-token')!;
  }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  it('is null standalone', () => {
    expect(buildSessionCheck({})).toBeNull();
  });

  it('verifies the PS-01 token: invalid ends it, the grant sets the level, no grant ends it', async () => {
    let verdict: unknown = { valid: true, permissions: [`module:${MODULE_SLUG}:view`] };
    const check = identity((path, _q, body) => {
      expect(path).toBe('/api/tokens/verify');
      expect(body.token).toBe('t');
      return json(verdict);
    });
    expect(await check({ kind: 'token', token: 't' })).toEqual({ status: 'valid', access: 'view' });
    verdict = { valid: false };
    expect(await check({ kind: 'token', token: 't' })).toEqual({ status: 'ended' });
    verdict = { valid: true, permissions: ['module:some-other-module:manage'] };
    expect(await check({ kind: 'token', token: 't' })).toEqual({ status: 'ended' });
  });

  it('asks the directory for a shell’s session, by email', async () => {
    const check = identity((path, q) => {
      expect(path).toBe('/api/directory/holders');
      return json({
        holders: q.get('permission')!.endsWith(':manage') ? [] : ['ada@example', 'eve@example'],
        signed_out: { 'eve@example': '2026-12-24T08:00:00.000Z' },
      });
    });
    expect(await check({ kind: 'directory', email: 'Ada@Example' })).toEqual({ status: 'valid', access: 'edit', signedOutAt: null });
    expect(await check({ kind: 'directory', email: 'eve@example' })).toEqual({ status: 'valid', access: 'edit', signedOutAt: Date.parse('2026-12-24T08:00:00Z') });
    expect(await check({ kind: 'directory', email: 'gone@example' })).toEqual({ status: 'ended' });
  });

  it('calls an outage unreachable, never ended', async () => {
    const check = identity(() => json({ error: 'down' }, 503));
    expect(await check({ kind: 'token', token: 't' })).toEqual({ status: 'unreachable' });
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
    await send(gated(), 'POST', '/api/logout', cookieFor('view')).expect(200);
  });

  it('applies every rule in server/access.ts', async () => {
    // A stand-in behind the gate only: the rules are about the gate, and the
    // session routes themselves would answer (and sign people out) instead.
    const app = express();
    app.use('/api', requireAuth(sessions));
    app.use((_req, res) => {
      res.status(204).end();
    });
    for (const rule of ACCESS_RULES) {
      const path = concrete(rule.path);
      await send(app, rule.method, path, cookieFor(rule.access)).expect(204);
      const below = ACCESS_LEVELS[ACCESS_LEVELS.indexOf(rule.access) - 1];
      if (below) await send(app, rule.method, path, cookieFor(below)).expect(403);
    }
  });

  it('holds a rule whatever the letter case, since Express routes ignore it', async () => {
    const app = express();
    app.use('/api', requireAuth(sessions));
    app.use((_req, res) => {
      res.status(204).end();
    });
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
    a.use('/api', requireAuth(sessions, { allowedOrigins: [SHELL] }));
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
    // Routes are mounted in server/app.ts, or from a file of their own beside
    // it (the AI-apps screen in server/mcp.ts, MOD-18's stack address).
    const serverDir = new URL('../server/', import.meta.url);
    const app = readdirSync(serverDir)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => readFileSync(new URL(f, serverDir), 'utf8'))
      .join('\n')
      // server/change-log.ts serves other prefixes too; here it is /api.
      .replaceAll('`${base}/change-log`', "'/api/change-log'");
    // A shell mounts its account routes from server/account.ts, under /api.
    const accountFile = new URL('../server/account.ts', import.meta.url);
    // The session routes every module shares are mounted from server/auth.ts.
    const account =
      (existsSync(accountFile) ? readFileSync(accountFile, 'utf8') : '') +
      readFileSync(new URL('../server/auth.ts', import.meta.url), 'utf8');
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

  it('tells PS-01 whose sign-in it forwards: the person\'s address, beside the machine token', async () => {
    const seen: Record<string, string>[] = [];
    vi.stubGlobal('fetch', async (url: string | URL, init?: { headers?: Record<string, string> }) => {
      seen.push(init?.headers ?? {});
      const path = new URL(String(url)).pathname;
      const body = path === '/api/login' ? { token: 't', user: { id: 1, email: 'ada@example' } } : { valid: true, permissions: ['platform:admin'] };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const verify = buildLoginVerifier({ identityUrl: 'http://identity.test', identityOrg: 'acme' }, 'machine-token');
    await verify('ada@example', 'pw', undefined, { ip: '203.0.113.7' });
    expect(seen[0]).toMatchObject({ 'X-Client-IP': '203.0.113.7', 'X-Service-Token': 'machine-token' });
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
