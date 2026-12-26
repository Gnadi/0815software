import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { loginModeOf } from '../server/sso.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { buildPlatform, noopPlatform, type PlatformHooks, type TicketCreatedInfo } from '../server/platform.js';
import type { HelpdeskAuthConfig as AuthConfig } from '../server/tokens.js';

const auth: AuthConfig = {
  username: 'agent',
  password: 'test-password',
  secret: 'test-secret',
  ttlHours: 1,
  secureCookie: false,
  intakeSecret: 'test-intake-secret',
};

let db: Database.Database;

function appWith(platform: PlatformHooks): Express {
  return createApp({ db, auth, now: () => Date.parse('2026-07-19T09:00:00Z'), platform });
}

async function agentCookie(app: Express): Promise<string> {
  const res = await request(app).post('/api/login').send({ username: 'agent', password: 'test-password' });
  return res.headers['set-cookie']![0]!.split(';')[0]!;
}

beforeEach(() => {
  db = openDb(':memory:');
  seed(db);
});

describe('platform integration', () => {
  it('fires ticketCreated on web intake', async () => {
    const calls: TicketCreatedInfo[] = [];
    const app = appWith({
      ...noopPlatform,
      async ticketCreated(info) {
        calls.push(info);
      },
    });
    const res = await request(app)
      .post('/api/intake/web')
      .send({ requester_name: 'Zoe', requester_email: 'zoe@example.com', subject: 'Help', body: 'It broke' });
    expect(res.status).toBe(201);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.ref).toBe(res.body.ref);
    expect(calls[0]!.requesterEmail).toBe('zoe@example.com');
  });

  it('a failing ticketCreated hook never fails intake (best-effort)', async () => {
    const app = appWith({
      ...noopPlatform,
      async ticketCreated() {
        throw new Error('audit log down');
      },
    });
    const res = await request(app)
      .post('/api/intake/web')
      .send({ requester_name: 'Zoe', requester_email: 'zoe@example.com', subject: 'Help', body: 'x' });
    expect(res.status).toBe(201);
  });

  it('suggest-reply returns the AI draft, or 501 when unconfigured', async () => {
    // Configured AI → returns the draft.
    const withAi = appWith({
      ...noopPlatform,
      async suggestReply(info) {
        return `Draft reply for ${info.ref}`;
      },
    });
    const cookie = await agentCookie(withAi);
    const created = await request(withAi)
      .post('/api/intake/web')
      .send({ requester_name: 'Zoe', requester_email: 'zoe@example.com', subject: 'Help', body: 'x' });
    const suggest = await request(withAi).post(`/api/tickets/${created.body.ref}/suggest-reply`).set('Cookie', cookie);
    expect(suggest.status).toBe(200);
    expect(suggest.body.suggestion).toContain(created.body.ref);

    // Standalone (no AI) → 501.
    const standalone = createApp({ db, auth, platform: buildPlatform({}) });
    const c2 = await agentCookie(standalone);
    const s2 = await request(standalone).post(`/api/tickets/${created.body.ref}/suggest-reply`).set('Cookie', c2);
    expect(s2.status).toBe(501);
  });
});


describe('SSO login-exchange', () => {
  it('tells the login form which credentials this deployment accepts', async () => {
    // Public on purpose: the form reads it before anyone is signed in.
    await request(createApp({ db, auth }))
      .get('/api/auth-mode')
      .expect(200)
      .expect({ sso: false, defaultCredentials: false });
    await request(createApp({ db, auth, loginMode: { sso: true, org: 'acme' } }))
      .get('/api/auth-mode')
      .expect(200)
      .expect({ sso: true, org: 'acme', defaultCredentials: false });
  });

  it('reads the login mode off the same config the verifier switches on', () => {
    expect(loginModeOf({})).toEqual({ sso: false });
    expect(loginModeOf({ identityUrl: 'http://ps01:4001' })).toEqual({ sso: false });
    expect(loginModeOf({ identityUrl: 'http://ps01:4001', identityOrg: 'acme' })).toEqual({
      sso: true,
      org: 'acme',
    });
  });

  it('lets PS-01 decide the login, bypassing local credentials', async () => {
    // The injected verifier stands in for a configured PS-01: it approves
    // despite a wrong local password, so the module must still issue a session.
    const app = createApp({ db, auth, verifyLogin: async () => ({ ok: true, actor: 'ada@acme.test', access: 'manage', recoveryCodes: null, identityToken: 'ps01-session', permissions: [] }) });
    await request(app).post('/api/login').send({ username: 'agent', password: 'wrong-password' }).expect(200);
  });

  it('rejects when PS-01 rejects, even with correct local credentials', async () => {
    const app = createApp({ db, auth, verifyLogin: async () => ({ ok: false, reason: 'rejected' }) });
    await request(app).post('/api/login').send({ username: 'agent', password: 'test-password' }).expect(401);
  });

  it('falls back to local credentials when SSO is unconfigured (null)', async () => {
    const app = createApp({ db, auth, verifyLogin: async () => null });
    await request(app).post('/api/login').send({ username: 'agent', password: 'nope' }).expect(401);
    await request(app).post('/api/login').send({ username: 'agent', password: 'test-password' }).expect(200);
  });
});

describe('the session carries who is acting', () => {
  /** Sign in through a configured PS-01 and keep the resulting session. */
  async function ssoSession(actor: string): Promise<{ app: Express; cookie: string }> {
    const app = createApp({
      db,
      auth,
      now: () => Date.parse('2026-07-19T09:00:00Z'),
      verifyLogin: async () => ({ ok: true, actor, access: 'manage', recoveryCodes: null, identityToken: 'ps01-session', permissions: [] }),
    });
    const res = await request(app).post('/api/login').send({ username: 'anything', password: 'anything' });
    expect(res.status).toBe(200);
    expect(res.body.agent).toBe(actor);
    return { app, cookie: res.headers['set-cookie']![0]!.split(';')[0]! };
  }

  it('records the PS-01 identity on the ticket history, not "agent"', async () => {
    const { app, cookie } = await ssoSession('ada@acme.test');
    const created = await request(app)
      .post('/api/intake/web')
      .send({ subject: 'Printer on fire', body: 'again', requester_name: 'R', requester_email: 'r@x.test' });
    const ref = created.body.ref as string;

    await request(app).post(`/api/tickets/${ref}/status`).set('Cookie', cookie).send({ to: 'open' }).expect(200);

    const detail = await request(app).get(`/api/tickets/${ref}`).set('Cookie', cookie);
    const actors = (detail.body.events as { actor: string }[]).map((e) => e.actor);
    expect(actors).toContain('ada@acme.test');
    expect(actors).not.toContain('agent');
  });

  it('tells two people apart on the same ticket', async () => {
    const ada = await ssoSession('ada@acme.test');
    const bob = await ssoSession('bob@acme.test');
    const created = await request(ada.app)
      .post('/api/intake/web')
      .send({ subject: 'Two hands', body: 'x', requester_name: 'R', requester_email: 'r@x.test' });
    const ref = created.body.ref as string;

    await request(ada.app).post(`/api/tickets/${ref}/status`).set('Cookie', ada.cookie).send({ to: 'open' });
    await request(bob.app).post(`/api/tickets/${ref}/priority`).set('Cookie', bob.cookie).send({ priority: 'high' });

    const detail = await request(ada.app).get(`/api/tickets/${ref}`).set('Cookie', ada.cookie);
    const actors = new Set((detail.body.events as { actor: string }[]).map((e) => e.actor));
    expect(actors.has('ada@acme.test')).toBe(true);
    expect(actors.has('bob@acme.test')).toBe(true);
  });

  it('falls back to the local admin when SSO is not configured', async () => {
    const app = createApp({ db, auth, now: () => Date.parse('2026-07-19T09:00:00Z') });
    const cookie = await agentCookie(app);
    const me = await request(app).get('/api/config').set('Cookie', cookie);
    expect(me.body.agent).toBe('agent');
  });

  it('refuses the token shape from before the actor existed', async () => {
    // "<expiry>.<hmac(expiry)>", MACed without the `session.` domain. Sessions
    // now have one, so this shape can no longer be valid and is not parsed.
    const { createHmac } = await import('node:crypto');
    const expiry = String(Date.now() + 3600_000);
    const legacy = `${expiry}.${createHmac('sha256', auth.secret).update(expiry).digest('hex')}`;
    const app = createApp({ db, auth, now: () => Date.parse('2026-07-19T09:00:00Z') });

    const res = await request(app).get('/api/config').set('Cookie', `mod12_session=${legacy}`);
    expect(res.status).toBe(401);
  });

  it('refuses a token pointed at another session', async () => {
    const { cookie } = await ssoSession('ada@acme.test');
    const app = createApp({ db, auth, now: () => Date.parse('2026-07-19T09:00:00Z') });
    const [name, token] = cookie.split('=') as [string, string];
    const [expiry, , mac] = token.split('.') as [string, string, string];
    const forged = `${expiry}.${Buffer.from('root@acme.test').toString('base64url')}.${mac}`;

    const res = await request(app).get('/api/config').set('Cookie', `${name}=${forged}`);
    expect(res.status).toBe(401);
  });
});

/**
 * The draft goes to PS-04's small class when one is set up — free, and with a
 * local model the thread stays on the server — and to the former call only
 * when PS-04 has no class (or predates them). A PS-04 double records what
 * it was asked.
 */
describe('suggest-reply through PS-04', () => {
  let server: Server;
  let seen: { path: string; body: Record<string, unknown> | null }[];
  let tiers: { status: number; json: unknown };
  let model: { status: number; json: unknown };

  async function ps04(): Promise<string> {
    seen = [];
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        seen.push({ path: req.url ?? '', body: raw ? JSON.parse(raw) : null });
        const answer =
          req.url === '/api/tiers' ? tiers
          : (seen.at(-1)!.body ?? {}).tier ? model
          : { status: 200, json: { text: 'demo draft', usage: {}, provider: 'mock' } };
        res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.json));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  async function draft(): Promise<request.Response> {
    const app = createApp({ db, auth, platform: buildPlatform({ aiUrl: await ps04(), serviceToken: 't' }) });
    const cookie = await agentCookie(app);
    const created = await request(app)
      .post('/api/intake/web')
      .send({ requester_name: 'Zoe', requester_email: 'zoe@example.com', subject: 'Checkout kaputt', body: 'Seit 8 Uhr Fehler 500.' });
    return request(app).post(`/api/tickets/${created.body.ref}/suggest-reply`).set('Cookie', cookie);
  }

  it('asks the small class, says the thread holds personal data, and names the agent', async () => {
    tiers = { status: 200, json: { tiers: [{ tier: 'small', models: [{ id: 3, label: 'Qwen 3.5 4B (local)', kind: 'local' }] }] } };
    model = { status: 200, json: { id: 1, model_id: 3, provider: 'local', model: 'qwen3.5-4b', text: 'Sehr geehrte Frau Zoe …', tool_calls: [], stop_reason: 'end', usage: {}, cost_microcents: 0 } };
    const res = await draft();
    expect(res.status).toBe(200);
    expect(res.body.suggestion).toBe('Sehr geehrte Frau Zoe …');
    const call = seen.find((x) => x.path === '/api/chat/completions')!.body!;
    expect(call).toMatchObject({ tier: 'small', personal_data: true, priority: 'interactive', actor: 'agent', keep_content: false });
    expect(JSON.stringify(call.messages)).toContain('Seit 8 Uhr Fehler 500.');
  });

  it('keeps the former call while PS-04 has no class set up, or no classes at all', async () => {
    tiers = { status: 200, json: { tiers: [{ tier: 'small', models: [] }] } };
    expect((await draft()).body.suggestion).toBe('demo draft');
    // Flagged there too: PS-04 then answers from the demo or an own Ollama, never from a vendor.
    expect(seen.find((x) => x.path === '/api/chat/completions')!.body).toMatchObject({ personal_data: true, keep_content: false });
    server.close();
    tiers = { status: 404, json: { error: 'Not found' } };
    expect((await draft()).body.suggestion).toBe('demo draft');
  });

  it('says why there is no draft when the class refuses, instead of a bare 500', async () => {
    tiers = { status: 200, json: { tiers: [{ tier: 'small', models: [{ id: 9, label: 'Cloud', kind: 'openai-compatible' }] }] } };
    model = { status: 409, json: { error: 'No model of the class "small" can take this call', details: [{ field: 'model:9', message: 'Cloud: not approved for personal data' }] } };
    const res = await draft();
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/^No draft: .*class "small"/);
  });
});

