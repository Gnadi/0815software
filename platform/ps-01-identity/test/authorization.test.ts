import { createHash, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { serviceCaller } from '../server/callers.js';
import { COOKIE_NAME } from '../server/auth.js';
import type { ClientFetch } from '../server/authorization.js';

/**
 * PS-01 as the OAuth 2.1 authorization server for the stack's MCP address
 * (server/authorization.ts; docs/MCP-SERVER-PLAN.md § 9 invariant 6 and
 * § 10 "OAuth-Ablauf mit PKCE, CIMD, Zustimmung, Audience, Widerruf").
 */

const ISSUER = 'https://id.acme.example';
const MCP = 'https://agents.acme.example/mcp/stack';
const CLIENT = 'https://claude.example/oauth/client.json';
const REDIRECT = 'https://claude.example/callback';

let db: Database.Database;
let app: Express;
let clock: number;
let fetched: string[];
let documents: Record<string, unknown>;

const clientFetch: ClientFetch = async (url) => {
  fetched.push(url);
  const doc = documents[url];
  return { ok: doc !== undefined, status: doc === undefined ? 404 : 200, text: async () => JSON.stringify(doc ?? {}) };
};

beforeEach(async () => {
  db = openDb(':memory:');
  await seed(db);
  clock = Date.parse('2026-12-07T09:00:00Z');
  fetched = [];
  documents = { [CLIENT]: { client_id: CLIENT, client_name: 'Claude', redirect_uris: [REDIRECT] } };
  app = createApp({
    db,
    session: { secret: 's', ttlHours: 1, secureCookie: false },
    selfBaseUrl: ISSUER,
    now: () => clock,
    callers: [serviceCaller('mod-18-ai-agents', 'agents-token', ['grants']), serviceCaller('mod-03-inventory-management', 'stock-token', ['directory'])],
    authorizationServer: { resources: [MCP], clientFetch },
  });
});

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

const authorizeQuery = (challenge: string, over: Record<string, string> = {}) => ({
  response_type: 'code',
  client_id: CLIENT,
  redirect_uri: REDIRECT,
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state: 'st4te',
  resource: MCP,
  scope: 'mcp:read',
  ...over,
});

async function cookieFor(email: string, password: string): Promise<string> {
  const res = await request(app).post('/api/login').send({ org_slug: 'acme', email, password });
  expect(res.status).toBe(200);
  return `${COOKIE_NAME}=${encodeURIComponent(res.body.token as string)}`;
}

/** The consent page's ticket, as its script reads it. */
function ticketOf(html: string): string {
  const data = /<script type="application\/json" id="data">(.*?)<\/script>/s.exec(html)![1]!;
  return (JSON.parse(data) as { ticket: string }).ticket;
}

/** The whole dance: consent page, agree, code, tokens. */
async function connect(email = 'member@acme.test', password = 'demo-member') {
  const { verifier, challenge } = pkce();
  const cookie = await cookieFor(email, password);
  const page = await request(app).get('/oauth/authorize').query(authorizeQuery(challenge)).set('Cookie', cookie);
  expect(page.status).toBe(200);
  const decision = await request(app).post('/oauth/authorize/decision').set('Cookie', cookie).set('Origin', ISSUER).send({ ticket: ticketOf(page.text), approve: true });
  expect(decision.status).toBe(200);
  const back = new URL(decision.body.redirect_to as string);
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get('state')).toBe('st4te');
  expect(back.searchParams.get('iss')).toBe(ISSUER);
  const code = back.searchParams.get('code')!;
  const tokens = await request(app).post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: CLIENT, redirect_uri: REDIRECT, resource: MCP });
  expect(tokens.status).toBe(200);
  return { code, verifier, cookie, tokens: tokens.body as { access_token: string; refresh_token: string; expires_in: number; scope: string } };
}

const verify = (token: string, resource = MCP) => request(app).post('/api/oauth/tokens/verify').send({ token, resource });

describe('the authorization server', () => {
  it('is off without an MCP address to issue tokens for', async () => {
    const off = createApp({ db, session: { secret: 's', ttlHours: 1, secureCookie: false } });
    expect((await request(off).get('/.well-known/oauth-authorization-server')).status).toBe(404);
    expect((await request(off).get('/oauth/authorize')).status).toBe(404);
    expect((await request(off).post('/oauth/token').send({})).status).toBe(404);
  });

  it('publishes its metadata: PKCE S256, public clients, metadata documents', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server').expect(200);
    expect(res.body).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      token_endpoint: `${ISSUER}/oauth/token`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
    });
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('is in the language of the browser, every word of it, and formal in German', async () => {
    const { challenge } = pkce();
    const cookie = await cookieFor('member@acme.test', 'demo-member');
    const open = (language: string, signedIn: boolean, over: Record<string, string> = {}) => {
      const req = request(app).get('/oauth/authorize').query(authorizeQuery(challenge, over)).set('Accept-Language', language);
      return signedIn ? req.set('Cookie', cookie) : req;
    };
    /** What a person reads: between the tags, the title, and what the script may show. */
    const read = (html: string): string[] => {
      const say = Object.values((JSON.parse(/id="data">(.*?)<\/script>/s.exec(html)![1]!) as { say?: Record<string, string> }).say ?? {});
      return [...html.replace(/<script[^]*?<\/script>/g, '').split(/<[^>]*>/).map((s) => s.trim()).filter((s) => /\p{L}{2}/u.test(s)), ...say];
    };
    const names = ['Claude', '(claude.example)', MCP];
    for (const [signedIn, over] of [[false, {}], [true, {}], [false, { redirect_uri: 'https://elsewhere.example/' }]] as const) {
      const [en, de] = [await open('en', signedIn, over), await open('de-AT,de;q=0.9,en;q=0.5', signedIn, over)].map((r) => r.text);
      expect(de).toContain('<html lang="de">');
      expect(read(de!)).toHaveLength(read(en!).length);
      expect(read(de!).filter((s) => read(en!).includes(s) && !names.includes(s))).toEqual([]);
      expect(read(de!).join(' ')).not.toMatch(/\b(du|dich|dir|dein\w*)\b/i);
    }
    const expired = await request(app).post('/oauth/authorize/decision').set('Cookie', cookie).set('Origin', ISSUER).set('Accept-Language', 'de').send({ ticket: 'x' }).expect(400);
    expect(expired.body.error).toBe('Diese Anfrage ist abgelaufen. Bitte beginnen Sie in der App neu.');
  });

  it('signs in on its own page, asks, and hands out a token for exactly this address', async () => {
    const { challenge } = pkce();
    const anonymous = await request(app).get('/oauth/authorize').query(authorizeQuery(challenge)).expect(200);
    expect(anonymous.text).toContain('Sign in to connect an AI app');
    expect(anonymous.text).toContain('Claude');
    expect(anonymous.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(anonymous.headers['content-security-policy']).toContain("script-src 'self'");

    const { tokens } = await connect();
    expect(tokens).toMatchObject({ expires_in: 3600, scope: 'mcp:read' });
    expect(tokens.access_token).toMatch(/^oat\./);
    const ok = await verify(tokens.access_token).expect(200);
    expect(ok.body).toMatchObject({ valid: true, email: 'member@acme.test', org_slug: 'acme', client_id: CLIENT, client_name: 'Claude' });
    expect(Array.isArray(ok.body.permissions)).toBe(true);
    // Invariant 6: a token for another address is worth nothing there.
    expect((await verify(tokens.access_token, 'https://other.example/mcp')).body).toEqual({ valid: false });
    // Only MACs are stored.
    const stored = JSON.stringify(db.prepare('SELECT * FROM oauth_tokens').all());
    expect(stored).not.toContain(tokens.access_token.split('.')[2]);
  });

  it('refuses a client or redirect it cannot check, without redirecting anywhere', async () => {
    const { challenge } = pkce();
    const unknownRedirect = await request(app).get('/oauth/authorize').query(authorizeQuery(challenge, { redirect_uri: 'https://evil.example/cb' }));
    expect(unknownRedirect.status).toBe(400);
    expect(unknownRedirect.headers.location).toBeUndefined();
    documents[CLIENT] = { client_id: 'https://someone-else.example/c.json', redirect_uris: [REDIRECT] };
    const app2 = createApp({ db, session: { secret: 's', ttlHours: 1, secureCookie: false }, selfBaseUrl: ISSUER, authorizationServer: { resources: [MCP], clientFetch } });
    expect((await request(app2).get('/oauth/authorize').query(authorizeQuery(challenge))).status).toBe(400);
    for (const bad of ['http://claude.example/c.json', 'https://10.0.0.1/c.json', 'https://localhost/c.json', 'https://claude.example/']) {
      const res = await request(app2).get('/oauth/authorize').query(authorizeQuery(challenge, { client_id: bad }));
      expect(res.status).toBe(400);
    }
    expect(fetched.every((u) => u === CLIENT)).toBe(true);
  });

  it('sends a checked client back with an error for a request it will not serve', async () => {
    const { challenge } = pkce();
    const cases: [Record<string, string>, string][] = [
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
      [{ scope: 'mcp:write' }, 'invalid_scope'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
    ];
    for (const [over, code] of cases) {
      const res = await request(app).get('/oauth/authorize').query(authorizeQuery(challenge, over));
      expect(res.status).toBe(303);
      const to = new URL(res.headers.location as string);
      expect(to.origin + to.pathname).toBe(REDIRECT);
      expect(to.searchParams.get('error')).toBe(code);
      expect(to.searchParams.get('state')).toBe('st4te');
    }
  });

  it('takes the decision only from its own page and the person who saw it', async () => {
    const { challenge } = pkce();
    const member = await cookieFor('member@acme.test', 'demo-member');
    const owner = await cookieFor('owner@acme.test', 'demo-owner');
    const page = await request(app).get('/oauth/authorize').query(authorizeQuery(challenge)).set('Cookie', member);
    const ticket = ticketOf(page.text);
    await request(app).post('/oauth/authorize/decision').set('Cookie', member).send({ ticket, approve: true }).expect(403);
    await request(app).post('/oauth/authorize/decision').set('Cookie', member).set('Origin', 'https://evil.example').send({ ticket, approve: true }).expect(403);
    await request(app).post('/oauth/authorize/decision').set('Origin', ISSUER).send({ ticket, approve: true }).expect(401);
    await request(app).post('/oauth/authorize/decision').set('Cookie', owner).set('Origin', ISSUER).send({ ticket, approve: true }).expect(400);
    clock += 11 * 60_000;
    await request(app).post('/oauth/authorize/decision').set('Cookie', member).set('Origin', ISSUER).send({ ticket, approve: true }).expect(400);
    expect(db.prepare('SELECT COUNT(*) AS n FROM oauth_grants').get()).toEqual({ n: 0 });
  });

  it('declining sends the app away with access_denied and grants nothing', async () => {
    const { challenge } = pkce();
    const cookie = await cookieFor('member@acme.test', 'demo-member');
    const page = await request(app).get('/oauth/authorize').query(authorizeQuery(challenge)).set('Cookie', cookie);
    const res = await request(app).post('/oauth/authorize/decision').set('Cookie', cookie).set('Origin', ISSUER).send({ ticket: ticketOf(page.text), approve: false }).expect(200);
    expect(new URL(res.body.redirect_to as string).searchParams.get('error')).toBe('access_denied');
    expect(db.prepare('SELECT COUNT(*) AS n FROM oauth_grants').get()).toEqual({ n: 0 });
  });

  it('redeems a code once, with the verifier, for the client it was issued to', async () => {
    const { code, verifier, tokens } = await connect();
    // A second redemption means the code leaked: the connection it bought ends too.
    const again = await request(app).post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: CLIENT, redirect_uri: REDIRECT });
    expect(again.body.error).toBe('invalid_grant');
    expect((await verify(tokens.access_token)).body.valid).toBe(false);

    const second = await connect();
    expect((await verify(second.tokens.access_token)).body.valid).toBe(true);
  });

  it('refuses a wrong verifier, a foreign client and a late code', async () => {
    const { challenge } = pkce();
    const cookie = await cookieFor('member@acme.test', 'demo-member');
    const codeFor = async () => {
      const page = await request(app).get('/oauth/authorize').query(authorizeQuery(challenge)).set('Cookie', cookie);
      const decision = await request(app).post('/oauth/authorize/decision').set('Cookie', cookie).set('Origin', ISSUER).send({ ticket: ticketOf(page.text), approve: true });
      return new URL(decision.body.redirect_to as string).searchParams.get('code')!;
    };
    const wrong = pkce().verifier;
    expect((await request(app).post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code: await codeFor(), code_verifier: wrong, client_id: CLIENT, redirect_uri: REDIRECT })).body.error).toBe('invalid_grant');
    expect((await request(app).post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code: await codeFor(), code_verifier: wrong, client_id: 'https://x.example/c.json', redirect_uri: REDIRECT })).body.error).toBe('invalid_grant');
    const late = await codeFor();
    clock += 2 * 60_000;
    expect((await request(app).post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code: late, code_verifier: wrong, client_id: CLIENT, redirect_uri: REDIRECT })).body.error).toBe('invalid_grant');
  });

  it('refuses a code each on its own ground: late, another client, another redirect, a locked organization', async () => {
    const cookie = await cookieFor('member@acme.test', 'demo-member');
    // The right verifier every time: PKCE is not what refuses here.
    const { verifier, challenge } = pkce();
    const redeem = async (over: Record<string, string> = {}, before: () => void = () => undefined) => {
      const page = await request(app).get('/oauth/authorize').query(authorizeQuery(challenge)).set('Cookie', cookie);
      const decision = await request(app).post('/oauth/authorize/decision').set('Cookie', cookie).set('Origin', ISSUER).send({ ticket: ticketOf(page.text), approve: true });
      const code = new URL(decision.body.redirect_to as string).searchParams.get('code')!;
      before();
      const res = await request(app).post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: CLIENT, redirect_uri: REDIRECT, ...over });
      return res.body as { error?: string; access_token?: string };
    };
    const organization = (status: string) => db.prepare("UPDATE organizations SET status = ? WHERE slug = 'acme'").run(status);

    expect((await redeem()).access_token).toBeTruthy();
    expect(await redeem({ client_id: 'https://x.example/c.json' })).toMatchObject({ error: 'invalid_grant' });
    expect(await redeem({ redirect_uri: 'https://claude.example/other' })).toMatchObject({ error: 'invalid_grant' });
    expect(await redeem({}, () => void organization('suspended'))).toMatchObject({ error: 'invalid_grant' });
    organization('active');
    expect(await redeem({}, () => void (clock += 2 * 60_000))).toMatchObject({ error: 'invalid_grant' });
  });

  it('refreshes only for its own client, and not in a locked organization', async () => {
    const { tokens } = await connect();
    const refresh = (client_id: string) => request(app).post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id });
    expect((await refresh('https://x.example/c.json').expect(400)).body.error).toBe('invalid_grant');
    db.prepare("UPDATE organizations SET status = 'suspended' WHERE slug = 'acme'").run();
    expect((await refresh(CLIENT).expect(400)).body.error).toBe('invalid_grant');
    expect((await verify(tokens.access_token)).body.valid).toBe(false);
    db.prepare("UPDATE organizations SET status = 'active' WHERE slug = 'acme'").run();
    // Neither refusal spent the token.
    await refresh(CLIENT).expect(200);
  });

  it('rotates refresh tokens, and a reused one ends the connection', async () => {
    const { tokens } = await connect();
    const refreshed = await request(app).post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT }).expect(200);
    expect(refreshed.body.refresh_token).not.toBe(tokens.refresh_token);
    expect((await verify(refreshed.body.access_token)).body.valid).toBe(true);
    const reused = await request(app).post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT });
    expect(reused.status).toBe(400);
    expect((await verify(refreshed.body.access_token)).body.valid).toBe(false);
  });

  it('access tokens expire after an hour', async () => {
    const { tokens } = await connect();
    clock += 3600_000 + 1;
    expect((await verify(tokens.access_token)).body.valid).toBe(false);
  });

  it('ends with the person, and with the app revoking it', async () => {
    const { tokens } = await connect();
    db.prepare("UPDATE users SET status = 'disabled' WHERE email = 'member@acme.test'").run();
    expect((await verify(tokens.access_token)).body.valid).toBe(false);
    db.prepare("UPDATE users SET status = 'active' WHERE email = 'member@acme.test'").run();
    expect((await verify(tokens.access_token)).body.valid).toBe(true);
    await request(app).post('/oauth/revoke').type('form').send({ token: tokens.refresh_token }).expect(200);
    expect((await verify(tokens.access_token)).body.valid).toBe(false);
  });

  it('lists and ends connections for the module granted `grants` — within one organization', async () => {
    const { tokens } = await connect();
    await request(app).get('/api/oauth/grants').query({ org_slug: 'acme' }).set('X-Service-Token', 'stock-token').expect(403);
    const mine = await request(app).get('/api/oauth/grants').query({ org_slug: 'acme', email: 'member@acme.test', resource: MCP }).set('X-Service-Token', 'agents-token').expect(200);
    expect(mine.body.grants).toHaveLength(1);
    expect(mine.body.grants[0]).toMatchObject({ client_name: 'Claude', email: 'member@acme.test', resource: MCP });
    const theirs = await request(app).get('/api/oauth/grants').query({ org_slug: 'acme', email: 'owner@acme.test' }).set('X-Service-Token', 'agents-token').expect(200);
    expect(theirs.body.grants).toHaveLength(0);
    const id = mine.body.grants[0].id as string;
    // Someone else cannot end it in their own name.
    await request(app).post(`/api/oauth/grants/${id}/revoke`).set('X-Service-Token', 'agents-token').send({ org_slug: 'acme', email: 'owner@acme.test' }).expect(404);
    const ended = await request(app).post(`/api/oauth/grants/${id}/revoke`).set('X-Service-Token', 'agents-token').send({ org_slug: 'acme', email: 'member@acme.test', by: 'member@acme.test' }).expect(200);
    expect(ended.body.grant.revoked_at).not.toBeNull();
    expect((await verify(tokens.access_token)).body.valid).toBe(false);
  });
});
