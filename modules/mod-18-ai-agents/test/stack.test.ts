import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type Database from 'better-sqlite3';
import { IdentityClient } from '@0815software/platform-clients';
import { createApp as createIdentityApp } from '../../../platform/ps-01-identity/server/app.js';
import { openDb as openIdentityDb } from '../../../platform/ps-01-identity/server/db.js';
import { seed as seedIdentity } from '../../../platform/ps-01-identity/server/seed.js';
import { serviceCaller } from '../../../platform/ps-01-identity/server/callers.js';
import { COOKIE_NAME as IDENTITY_COOKIE } from '../../../platform/ps-01-identity/server/auth.js';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import type { StackOptions } from '../server/stack.js';

/**
 * The stack's one MCP address (server/stack.ts; docs/MCP-SERVER-PLAN.md § 9,
 * § 10 "MOD-18: Sammeln, Präfixe, Filter nach Stufe, ein Modul fällt aus"),
 * end to end: a REAL PS-01 issues the AI app's token through its consent
 * page and the person's delegation; stand-in modules ask PS-01 who is asking,
 * as server/mcp.ts does.
 */

const MCP = 'https://agents.acme.example/mcp/stack';
const CLAUDE = 'https://claude.example/oauth/client.json';
const OTHER_APP = 'https://other.example/oauth/client.json';
const REDIRECT = 'https://claude.example/callback';
const ISSUER = 'https://id.acme.example';
const auth: AuthConfig = { username: 'admin', password: 'x', secret: 'agents-secret', ttlHours: 1, secureCookie: false };

const servers: Server[] = [];
let identityApp: express.Express;
let identityUrl = '';
let inventoryUrl = '';
let offersUrl = '';
const asked: { module: string; tool: string; person: string; args: unknown; client?: string }[] = [];
const inboxAsked: { module: string; person: string; level: string }[] = [];

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type Tool = { name: string; title: string; description: string; inputSchema: Record<string, unknown>; _meta?: Record<string, unknown> };

/** A module's /mcp and /api/inbox, reduced to what matters: PS-01 decides who is asking. */
function fakeModule(slug: string, tools: Tool[]): express.Express {
  const app = express();
  app.use(express.json());
  const identity = new IdentityClient({ baseUrl: identityUrl, timeoutMs: 5_000 });
  app.post('/mcp', async (req, res) => {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    const verdict = await identity.verifyDelegation(token, slug);
    if (!verdict.valid) return void res.status(401).json({ error: 'Authentication required' });
    const may = verdict.permissions.some((p) => p === 'platform:admin' || p.startsWith(`module:${slug}:`));
    const { id, method, params } = req.body as { id: number; method: string; params: { name?: string; arguments?: unknown } };
    if (method === 'tools/list') return void res.json({ jsonrpc: '2.0', id, result: { tools: may ? tools : [] } });
    if (method === 'tools/call') {
      if (!may || !tools.some((t) => t.name === params.name)) return void res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
      asked.push({ module: slug, tool: params.name!, person: verdict.email, args: params.arguments, client: req.headers['user-agent'] });
      const data = { rows: [{ module: slug, tool: params.name }] };
      return void res.json({ jsonrpc: '2.0', id, result: { isError: false, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] } });
    }
    res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } });
  });
  app.get('/api/inbox', (req, res) => {
    if (req.headers['x-service-token'] !== 'peer-token') return void res.status(401).json({ error: 'Service token required' });
    inboxAsked.push({ module: slug, person: String(req.query.for), level: String(req.query.level) });
    res.json({ version: 1, module: slug, count: 1, items: [{ id: '1', kind: 'due', title: `Fällig in ${slug}`, detail: null, tone: 'warn', at: null, href: null }] });
  });
  return app;
}

const search = (name: string, roles: string[]): Tool => ({
  name,
  title: name,
  description: `Find things in ${name}`,
  inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer' } } },
  _meta: { 'stack/roles': roles },
});

beforeAll(async () => {
  const idDb = openIdentityDb(':memory:');
  await seedIdentity(idDb);
  const documents: Record<string, unknown> = {
    [CLAUDE]: { client_id: CLAUDE, client_name: 'Claude', redirect_uris: [REDIRECT] },
    [OTHER_APP]: { client_id: OTHER_APP, client_name: 'Other', redirect_uris: [REDIRECT] },
  };
  identityApp = createIdentityApp({
    db: idDb,
    session: { secret: 'id-secret', ttlHours: 1, secureCookie: false },
    selfBaseUrl: ISSUER,
    callers: [serviceCaller('mod-18-ai-agents', 'agents-token', ['delegation', 'grants'])],
    authorizationServer: {
      resources: [MCP, 'https://elsewhere.example/mcp'],
      clientFetch: async (url) => ({ ok: url in documents, status: url in documents ? 200 : 404, text: async () => JSON.stringify(documents[url] ?? {}) }),
    },
  });
  identityUrl = await listen(identityApp);
  inventoryUrl = await listen(fakeModule('inventory-management', [search('stock_find', ['search']), { name: 'stock_low', title: 'Unter Mindestbestand', description: 'Articles below reorder point', inputSchema: { type: 'object' } }]));
  offersUrl = await listen(fakeModule('offers', [search('offers_find', ['search', 'customer'])]));
});

afterAll(() => {
  for (const s of servers) s.close();
});

/** Through PS-01's consent page, as a person connecting an AI app does. */
async function connect(email: string, password: string, clientId = CLAUDE, resource = MCP): Promise<string> {
  const login = await request(identityApp).post('/api/login').send({ org_slug: 'acme', email, password });
  const cookie = `${IDENTITY_COOKIE}=${encodeURIComponent(login.body.token as string)}`;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const page = await request(identityApp)
    .get('/oauth/authorize')
    .query({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'x', resource })
    .set('Cookie', cookie);
  const ticket = (JSON.parse(/id="data">(.*?)<\/script>/s.exec(page.text)![1]!) as { ticket: string }).ticket;
  const decision = await request(identityApp).post('/oauth/authorize/decision').set('Cookie', cookie).set('Origin', ISSUER).send({ ticket, approve: true });
  const code = new URL(decision.body.redirect_to as string).searchParams.get('code')!;
  const tokens = await request(identityApp).post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT });
  return tokens.body.access_token as string;
}

let db: Database.Database;
let app: express.Express;

function stackOptions(): Omit<StackOptions, 'db' | 'allowed' | 'audit' | 'ownInbox'> {
  const identity = new IdentityClient({ baseUrl: identityUrl, serviceToken: 'agents-token', timeoutMs: 5_000 });
  return {
    modules: [
      { slug: 'inventory-management', label: 'Lager', url: inventoryUrl },
      { slug: 'offers', label: 'Angebote', url: offersUrl },
      // In the stack but down: the rest still answers.
      { slug: 'crm-lite', label: 'CRM', url: 'http://127.0.0.1:9' },
    ],
    publicUrl: MCP,
    authorizationServer: ISSUER,
    org: 'acme',
    verify: (token) => identity.verifyAccessToken(token, MCP),
    grants: {
      list: async (email) => (await identity.listGrants({ org_slug: 'acme', email, resource: MCP })).grants,
      revoke: async (id, email, by) => void (await identity.revokeGrant(id, { org_slug: 'acme', email, by })),
    },
    delegator: {
      issue: async (input) => {
        const { delegation, token } = await identity.issueDelegation({ org_slug: 'acme', ...input });
        return { id: delegation.id, token };
      },
      revoke: async (id) => void (await identity.revokeDelegation(id)),
    },
    secret: auth.secret,
    peerToken: 'peer-token',
  };
}

const as = (actor: string, access: 'view' | 'edit' | 'manage') => `${COOKIE_NAME}=${openSessions(db, auth).create(actor, access)}`;
const admin = () => as('owner@acme.test', 'manage');

const rpc = (token: string | null, method: string, params: Record<string, unknown> = {}) => {
  const req = request(app).post('/mcp/stack').send({ jsonrpc: '2.0', id: 1, method, params });
  return token ? req.set('Authorization', `Bearer ${token}`) : req;
};

async function switchOn(apps: { client_id: string; name: string }[] = [{ client_id: CLAUDE, name: 'Claude' }]) {
  await request(app).put('/api/mcp/settings').set('Cookie', admin()).send({ enabled: true }).expect(200);
  await request(app).put('/api/stack/settings').set('Cookie', admin()).send({ apps }).expect(200);
}

beforeEach(() => {
  db = openDb(':memory:');
  app = createApp({ db, auth, stack: stackOptions() });
  asked.length = 0;
  inboxAsked.length = 0;
});

describe('the stack’s one address', () => {
  it('answers 404 until the admin switches MCP on, and says why', async () => {
    expect((await rpc(null, 'initialize')).status).toBe(404);
    const screen = await request(app).get('/api/stack').set('Cookie', admin()).expect(200);
    expect(screen.body.available).toBe(false);
    expect(screen.body.blockers.join(' ')).toMatch(/MCP-Server dieses Moduls ist aus/);
    await switchOn();
    expect((await request(app).get('/api/stack').set('Cookie', admin())).body).toMatchObject({ available: true, endpoint: MCP });
  });

  it('tells an app without a token where to sign in (RFC 9728)', async () => {
    await switchOn();
    const res = await rpc(null, 'initialize').expect(401);
    expect(res.headers['www-authenticate']).toContain('resource_metadata="https://agents.acme.example/.well-known/oauth-protected-resource/mcp/stack"');
    const meta = await request(app).get('/.well-known/oauth-protected-resource/mcp/stack').expect(200);
    expect(meta.body).toMatchObject({ resource: MCP, authorization_servers: [ISSUER], scopes_supported: ['mcp:read'] });
  });

  it('accepts only tokens issued for this address', async () => {
    await switchOn();
    const elsewhere = await connect('owner@acme.test', 'demo-owner', CLAUDE, 'https://elsewhere.example/mcp');
    await rpc(elsewhere, 'initialize').expect(401);
    await rpc('oat.000000000000000000000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'initialize').expect(401);
    // A delegation or a module key is not a token for the stack either.
    await rpc('dlg.000000000000000000000000.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'initialize').expect(401);
  });

  it('lets in only apps the admin allows, and shows the admin who asked', async () => {
    await switchOn();
    const other = await connect('owner@acme.test', 'demo-owner', OTHER_APP);
    const refused = await rpc(other, 'initialize').expect(403);
    expect(refused.body.error).toMatch(/Other is not one of the AI apps/);
    const screen = await request(app).get('/api/stack').set('Cookie', admin()).expect(200);
    expect(screen.body.requests).toMatchObject([{ client_id: OTHER_APP, client_name: 'Other', attempts: 1, last_person: 'owner@acme.test' }]);
    // Only the admin allows an app (invariant 9).
    await request(app).put('/api/stack/settings').set('Cookie', as('ed@acme.test', 'edit')).send({ apps: [] }).expect(403);
    expect((await request(app).get('/api/stack').set('Cookie', as('ed@acme.test', 'view'))).body.requests).toEqual([]);
    await request(app).put('/api/stack/settings').set('Cookie', admin()).send({ apps: [...screen.body.apps, { client_id: OTHER_APP, name: 'Other' }] }).expect(200);
    await rpc(other, 'initialize').expect(200);
    expect((await request(app).get('/api/stack').set('Cookie', admin())).body.requests).toEqual([]);
    const history = db.prepare('SELECT actor, change FROM stack_settings_history ORDER BY id').all() as { actor: string; change: string }[];
    expect(history.at(-1)).toMatchObject({ actor: 'owner@acme.test' });
  });

  it('gathers the modules’ tools for the person, and a module that is down only takes its own', async () => {
    await switchOn();
    const owner = await connect('owner@acme.test', 'demo-owner');
    const init = await rpc(owner, 'initialize', { protocolVersion: '2026-07-28' }).expect(200);
    expect(init.body.result.serverInfo.name).toBe('stack');
    const tools = (await rpc(owner, 'tools/list').expect(200)).body.result.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
    expect(tools.map((t) => t.name).sort()).toEqual(['customer_overview', 'offers_find', 'search', 'stock_find', 'stock_low', 'whats_waiting']);
    expect(tools.every((t) => t.annotations.readOnlyHint)).toBe(true);
    // Mona holds no module here: the modules offer her nothing, PS-01 says so.
    const member = await connect('member@acme.test', 'demo-member');
    const hers = (await rpc(member, 'tools/list').expect(200)).body.result.tools as { name: string }[];
    expect(hers.map((t) => t.name).sort()).toEqual(['customer_overview', 'search', 'whats_waiting']);
  });

  it('calls a module’s tool as the person, and logs who, which app and which tool', async () => {
    await switchOn();
    const owner = await connect('owner@acme.test', 'demo-owner');
    const res = await rpc(owner, 'tools/call', { name: 'stock_low', arguments: {} }).expect(200);
    expect(res.body.result.structuredContent).toEqual({ rows: [{ module: 'inventory-management', tool: 'stock_low' }] });
    // The module's own call log names the app, not "node": its log column reads the User-Agent.
    expect(asked).toEqual([{ module: 'inventory-management', tool: 'stock_low', person: 'owner@acme.test', args: {}, client: 'Claude via MOD-18' }]);
    const call = db.prepare('SELECT actor, key_id, client, tool, ok FROM mcp_calls').get() as Record<string, unknown>;
    expect(call).toMatchObject({ actor: 'owner@acme.test', client: 'Claude', tool: 'stock_low', ok: 1 });
    expect(String(call.key_id)).toMatch(/^oauth:[a-f0-9]{24}$/);
    expect((await rpc(owner, 'tools/call', { name: 'nope' })).body.error.code).toBe(-32602);
  });

  it('searches and gathers a customer through the tools that declare those roles', async () => {
    await switchOn();
    const owner = await connect('owner@acme.test', 'demo-owner');
    const found = (await rpc(owner, 'tools/call', { name: 'search', arguments: { query: 'Huber', limit: 3 } }).expect(200)).body.result.structuredContent;
    expect(found.hits.map((h: { tool: string }) => h.tool).sort()).toEqual(['offers_find', 'stock_find']);
    expect(asked.every((a) => JSON.stringify(a.args) === JSON.stringify({ query: 'Huber', limit: 3 }))).toBe(true);
    asked.length = 0;
    const customer = (await rpc(owner, 'tools/call', { name: 'customer_overview', arguments: { customer: 'Huber GmbH' } }).expect(200)).body.result.structuredContent;
    expect(customer.hits.map((h: { tool: string }) => h.tool)).toEqual(['offers_find']);
    expect(asked).toMatchObject([{ tool: 'offers_find', args: { query: 'Huber GmbH' } }]);
    const bad = await rpc(owner, 'tools/call', { name: 'search', arguments: {} }).expect(200);
    expect(bad.body.result.isError).toBe(true);
  });

  it('asks every module’s inbox at the person’s level there', async () => {
    await switchOn();
    const owner = await connect('owner@acme.test', 'demo-owner');
    const waiting = (await rpc(owner, 'tools/call', { name: 'whats_waiting', arguments: {} }).expect(200)).body.result.structuredContent;
    expect(waiting.total).toBe(2);
    expect(waiting.modules.map((m: { module: string }) => m.module).sort()).toEqual(['Angebote', 'Lager']);
    expect(inboxAsked).toEqual(expect.arrayContaining([{ module: 'offers', person: 'owner@acme.test', level: 'manage' }]));
    expect(waiting.problems.join(' ')).toMatch(/CRM is not reachable/);
  });

  it('offers only the modules the admin chose', async () => {
    await switchOn();
    await request(app).put('/api/stack/settings').set('Cookie', admin()).send({ modules: ['offers'] }).expect(200);
    const owner = await connect('owner@acme.test', 'demo-owner');
    const tools = (await rpc(owner, 'tools/list').expect(200)).body.result.tools as { name: string }[];
    expect(tools.map((t) => t.name)).not.toContain('stock_low');
    expect(tools.map((t) => t.name)).toContain('offers_find');
    await request(app).put('/api/stack/settings').set('Cookie', admin()).send({ modules: ['payroll'] }).expect(422);
  });

  it('shows each person their connected apps; they end their own, the admin any', async () => {
    await switchOn();
    const ownerToken = await connect('owner@acme.test', 'demo-owner');
    await connect('member@acme.test', 'demo-member');
    const mine = (await request(app).get('/api/stack/connections').set('Cookie', as('member@acme.test', 'view')).expect(200)).body.connections as { id: string; client_name: string }[];
    expect(mine).toHaveLength(1);
    expect(mine[0]!.client_name).toBe('Claude');
    // PS-01 lives across these tests: earlier connections of Ada's are there too.
    const owners = (await request(app).get('/api/stack/connections').set('Cookie', admin())).body.connections as { id: string; client_name: string }[];
    const adasClaude = owners.find((g) => g.client_name === 'Claude')!;
    // Mona cannot end Ada's connection, nor see everyone's.
    await request(app).post(`/api/stack/connections/${adasClaude.id}/disconnect`).set('Cookie', as('member@acme.test', 'view')).expect(404);
    await request(app).get('/api/stack/connections/all').set('Cookie', as('member@acme.test', 'view')).expect(403);
    const everyone = (await request(app).get('/api/stack/connections/all').set('Cookie', admin())).body.connections as { email: string }[];
    expect(new Set(everyone.map((g) => g.email))).toEqual(new Set(['owner@acme.test', 'member@acme.test']));
    await request(app).post(`/api/stack/connections/${mine[0]!.id}/disconnect`).set('Cookie', as('member@acme.test', 'view')).expect(200);
    await request(app).post(`/api/stack/connections/${adasClaude.id}/disconnect`).set('Cookie', admin()).expect(200);
    await rpc(ownerToken, 'initialize').expect(401);
  });
});
