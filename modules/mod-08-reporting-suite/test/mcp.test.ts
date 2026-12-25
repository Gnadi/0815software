import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import type { AccessLevel } from '@0815software/platform-clients';
import { accessPolicy } from '../server/access.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, requireAuth, type AuthConfig, type SessionCheck, type SessionVerdict } from '../server/auth.js';
import { catalogueProblems, DENIED_ROUTE, levelOfTool, MCP_PROTOCOL_VERSIONS, mountMcp, parseRoute, validate, type McpTool } from '../server/mcp.js';
import { MCP_SERVER, MCP_TOOLS } from '../server/mcp-tools.js';
import { buildApp, mcpActor, seedForUpgrade } from './fixture.js';

/**
 * The module as an MCP server (server/mcp.ts, docs/MCP-CONTRACT.md).
 *
 * Byte-identical in every module that carries server/mcp.ts. What differs is
 * `server/mcp-tools.ts` — the tools — and this suite reads them, calls each
 * with its own example against the demo data, and holds the README to them.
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

interface Stack {
  app: Express;
  db: Database.Database;
  cookie: (access: AccessLevel, actor?: string) => string;
}

async function stack(options: { mcpAllowed?: boolean; checkSession?: SessionCheck | null; seed?: boolean } = {}): Promise<Stack> {
  const db = openDb(':memory:');
  if (options.seed) await seedForUpgrade(db, mkdtempSync(join(tmpdir(), 'mcp-')));
  const app = buildApp({ db, auth, mcpAllowed: options.mcpAllowed, checkSession: options.checkSession ?? null });
  const sessions = openSessions(db, auth);
  return { app, db, cookie: (access, actor = 'ada@example') => `${COOKIE_NAME}=${sessions.create(actor, access)}` };
}

const manage = (s: Stack) => s.cookie('manage', 'boss@example');

async function switchOn(s: Stack, settings: Record<string, unknown> = { enabled: true, keys_allowed: true }): Promise<void> {
  await request(s.app).put('/api/mcp/settings').set('Cookie', manage(s)).send(settings).expect(200);
}

async function keyFor(s: Stack, access: AccessLevel, scope: 'view' | 'edit' = 'view', actor = 'ada@example'): Promise<string> {
  const res = await request(s.app).post('/api/mcp/keys').set('Cookie', s.cookie(access, actor)).send({ label: 'Claude', scope }).expect(201);
  return res.body.secret as string;
}

const rpc = (s: Stack, key: string | null, method: string, params: Record<string, unknown> = {}, id: number | null = 1) => {
  const req = request(s.app).post('/mcp');
  if (key) req.set('Authorization', `Bearer ${key}`);
  return req.send({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params });
};

/** Every route the app serves, as `METHOD /path`. */
function routesOf(app: Express): Set<string> {
  const found = new Set<string>();
  const stackOf = (app as unknown as { router: { stack: { route?: { path: string; methods: Record<string, boolean> } }[] } }).router.stack;
  for (const layer of stackOf) {
    if (!layer.route) continue;
    for (const method of Object.keys(layer.route.methods)) found.add(`${method.toUpperCase()} ${layer.route.path}`);
  }
  return found;
}

describe('the catalogue', () => {
  it('keeps the rules: names, real routes, nothing denied, nothing that needs manage', async () => {
    expect(catalogueProblems(MCP_TOOLS, accessPolicy)).toEqual([]);
    const routes = routesOf((await stack()).app);
    for (const tool of MCP_TOOLS) expect(routes, `${tool.name} names ${tool.route}`).toContain(tool.route);
  });

  it('refuses a tool on the deny list, one that needs manage, and a broken example', () => {
    const base: McpTool = { name: 'x_list', title: 'X', description: 'Lists every x there is, newest first.', route: 'GET /api/x', inputSchema: { type: 'object' }, example: {} };
    expect(catalogueProblems([{ ...base, route: 'POST /api/invoices/:id/finalize' }], accessPolicy).join()).toMatch(/deny list/);
    expect(catalogueProblems([{ ...base, route: 'GET /api/sessions' }], accessPolicy).join()).toMatch(/deny list|manage/);
    expect(catalogueProblems([{ ...base, route: 'DELETE /api/x/:id' }], accessPolicy).join()).toMatch(/must be/);
    expect(catalogueProblems([{ ...base, inputSchema: { type: 'object', required: ['q'] } }], accessPolicy).join()).toMatch(/example/);
    expect(catalogueProblems([base, base], accessPolicy).join()).toMatch(/twice/);
    // A tool the stack may ask a search term must take one.
    expect(catalogueProblems([{ ...base, roles: ['search'] }], accessPolicy).join()).toMatch(/query: string/);
    for (const path of ['/api/invoices/1/send', '/api/payments', '/api/users', '/api/stock/export.csv', '/api/mcp/settings']) {
      expect(DENIED_ROUTE.test(path), path).toBe(true);
    }
  });

  it('is documented: the README lists exactly these tools', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const section = /^## MCP tools\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(readme)?.[1] ?? '';
    expect(section, 'README needs a "## MCP tools" section').not.toBe('');
    const listed = new Set([...section.matchAll(/^\|\s*`([a-z][a-z0-9_]*)`/gm)].map((m) => m[1]));
    expect([...listed].sort()).toEqual(MCP_TOOLS.map((t) => t.name).sort());
    for (const tool of MCP_TOOLS) {
      const line = section.split('\n').find((l) => l.startsWith(`| \`${tool.name}\``)) ?? '';
      expect(line, `${tool.name}: route`).toContain(parseRoute(tool.route).path);
      expect(line, `${tool.name}: level`).toContain(`\`${levelOfTool(tool, accessPolicy)}\``);
    }
  });
});

describe('off until the admin switches it on', () => {
  it('answers 404 on a fresh install', async () => {
    const s = await stack();
    await rpc(s, null, 'initialize').expect(404);
  });

  it('cannot be switched on below manage, nor when the operator forbids it', async () => {
    const s = await stack();
    await request(s.app).put('/api/mcp/settings').set('Cookie', s.cookie('edit')).send({ enabled: true }).expect(403);
    const braked = await stack({ mcpAllowed: false });
    await request(braked.app).put('/api/mcp/settings').set('Cookie', manage(braked)).send({ enabled: true }).expect(409);
    await rpc(braked, null, 'initialize').expect(404);
  });

  it('records who switched what, append-only', async () => {
    const s = await stack();
    await switchOn(s);
    const rows = s.db.prepare('SELECT actor, change FROM mcp_settings_history').all() as { actor: string; change: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor).toBe('boss@example');
    expect(JSON.parse(rows[0]!.change)).toMatchObject({ enabled: { from: false, to: true }, keys_allowed: { from: false, to: true } });
  });

  it('refuses unknown write tools and bad limits', async () => {
    const s = await stack();
    const res = await request(s.app).put('/api/mcp/settings').set('Cookie', manage(s)).send({ write_tools: ['nope'], calls_per_minute: 0 }).expect(422);
    expect(res.body.details.map((d: { field: string }) => d.field).sort()).toEqual(['calls_per_minute', 'write_tools']);
  });
});

describe('personal keys', () => {
  it('exist only once the admin allows them', async () => {
    const s = await stack();
    await switchOn(s, { enabled: true });
    await request(s.app).post('/api/mcp/keys').set('Cookie', s.cookie('view')).send({ label: 'Claude' }).expect(409);
  });

  it('are shown once and stored only as a MAC', async () => {
    const s = await stack();
    await switchOn(s);
    const secret = await keyFor(s, 'view');
    expect(secret).toMatch(/^mcp\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    const listed = await request(s.app).get('/api/mcp/keys').set('Cookie', s.cookie('view')).expect(200);
    expect(JSON.stringify(listed.body)).not.toContain(secret.split('.')[2]);
    const stored = JSON.stringify(s.db.prepare('SELECT * FROM mcp_keys').all());
    expect(stored).not.toContain(secret.split('.')[2]);
  });

  it('never carry more than the person holds, and never manage', async () => {
    const s = await stack();
    await switchOn(s);
    await request(s.app).post('/api/mcp/keys').set('Cookie', s.cookie('view')).send({ label: 'x', scope: 'edit' }).expect(422);
    await request(s.app).post('/api/mcp/keys').set('Cookie', manage(s)).send({ label: 'x', scope: 'manage' }).expect(422);
  });

  it('are revoked by their owner or an admin, and nobody else', async () => {
    const s = await stack();
    await switchOn(s);
    await keyFor(s, 'view');
    const [key] = (await request(s.app).get('/api/mcp/keys/all').set('Cookie', manage(s)).expect(200)).body.keys as { id: string }[];
    await request(s.app).get('/api/mcp/keys/all').set('Cookie', s.cookie('edit')).expect(403);
    await request(s.app).post(`/api/mcp/keys/${key!.id}/revoke`).set('Cookie', s.cookie('edit', 'eve@example')).expect(404);
    await request(s.app).post(`/api/mcp/keys/${key!.id}/revoke`).set('Cookie', manage(s)).expect(200);
  });
});

describe('the endpoint', () => {
  let s: Stack;
  let key: string;
  beforeAll(async () => {
    s = await stack({ seed: true });
    await switchOn(s);
    // The demo person whose key calls the examples (test/fixture.ts).
    key = await keyFor(s, 'manage', 'edit', mcpActor);
  });

  it('needs a valid key', async () => {
    const none = await rpc(s, null, 'initialize').expect(401);
    expect(none.headers['www-authenticate']).toMatch(/^Bearer /);
    // One character off. Not a fixed letter: a key that already ends in it would stay valid (1 in 64 runs).
    await rpc(s, `${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}`, 'initialize').expect(401);
    await rpc(s, 'mcp.nonsense', 'initialize').expect(401);
  });

  it('refuses browser pages, batches and other methods', async () => {
    await request(s.app).post('/mcp').set('Authorization', `Bearer ${key}`).set('Origin', 'https://evil.example').send({ jsonrpc: '2.0', id: 1, method: 'ping' }).expect(403);
    await request(s.app).post('/mcp').set('Authorization', `Bearer ${key}`).send([{ jsonrpc: '2.0', id: 1, method: 'ping' }]).expect(400);
    await request(s.app).get('/mcp').expect(405);
  });

  it('initializes, pings and takes notifications', async () => {
    const init = await rpc(s, key, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }).expect(200);
    expect(init.body.result.protocolVersion).toBe('2025-06-18');
    expect(init.body.result.capabilities.tools).toBeDefined();
    const unknown = await rpc(s, key, 'initialize', { protocolVersion: '1999-01-01' }).expect(200);
    expect(unknown.body.result.protocolVersion).toBe(MCP_PROTOCOL_VERSIONS[0]);
    expect((await rpc(s, key, 'ping').expect(200)).body.result).toEqual({});
    await rpc(s, key, 'notifications/initialized', {}, null).expect(202);
    expect((await rpc(s, key, 'resources/list').expect(200)).body.error.code).toBe(-32601);
  });

  it('lists tools with hints that follow the access policy', async () => {
    const { tools } = (await rpc(s, key, 'tools/list').expect(200)).body.result as { tools: { name: string; annotations: { readOnlyHint: boolean } }[] };
    const reads = MCP_TOOLS.filter((t) => levelOfTool(t, accessPolicy) === 'view');
    expect(tools.map((t) => t.name).sort()).toEqual(reads.map((t) => t.name).sort());
    for (const tool of tools) expect(tool.annotations.readOnlyHint).toBe(true);
    // What the stack's search and customer overview may ask, as the catalogue says.
    for (const tool of tools as { name: string; _meta?: Record<string, unknown> }[]) {
      const roles = MCP_TOOLS.find((t) => t.name === tool.name)!.roles;
      expect(tool._meta?.['stack/roles']).toEqual(roles && roles.length > 0 ? roles : undefined);
    }
  });

  it('answers every tool with its example, as its outputSchema says', async () => {
    for (const tool of MCP_TOOLS.filter((t) => levelOfTool(t, accessPolicy) === 'view')) {
      const res = await rpc(s, key, 'tools/call', { name: tool.name, arguments: tool.example }).expect(200);
      const result = res.body.result as { isError: boolean; structuredContent: unknown; content: { text: string }[] };
      expect(result.isError, `${tool.name}: ${result.content?.[0]?.text}`).toBe(false);
      if (tool.outputSchema) expect(validate(tool.outputSchema, result.structuredContent), tool.name).toEqual([]);
    }
  });

  it('says what is wrong with the arguments instead of calling', async () => {
    const tool = MCP_TOOLS[0]!;
    const res = await rpc(s, key, 'tools/call', { name: tool.name, arguments: { no_such_argument: 1 } }).expect(200);
    expect(res.body.result.isError).toBe(true);
    expect((await rpc(s, key, 'tools/call', { name: 'no_such_tool' }).expect(200)).body.error.code).toBe(-32602);
  });

  it('reaches no other route when an id is a dot segment', async () => {
    for (const tool of MCP_TOOLS.filter((t) => t.request && levelOfTool(t, accessPolicy) === 'view')) {
      const args = Object.fromEntries(Object.entries(tool.example).map(([k, v]) => [k, typeof v === 'string' ? '..' : v]));
      if (validate(tool.inputSchema, args).length > 0 || !Object.values(tool.request!(args).params ?? {}).includes('..')) continue;
      const res = await rpc(s, key, 'tools/call', { name: tool.name, arguments: args }).expect(200);
      expect(res.body.result.isError, tool.name).toBe(true);
      expect(res.body.result.content[0].text, tool.name).toMatch(/^Not found: "\.\."/);
    }
  });

  it('logs who called what — never the arguments or the answer', async () => {
    const calls = (await request(s.app).get('/api/mcp/calls').set('Cookie', manage(s)).expect(200)).body.calls as Record<string, unknown>[];
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]).toMatchObject({ actor: mcpActor, ok: expect.any(Boolean) });
    expect(Object.keys(calls[0]!).sort()).toEqual(['actor', 'at', 'client', 'key_id', 'ms', 'ok', 'status', 'tool']);
  });

  it('stops a revoked key at once', async () => {
    const own = await keyFor(s, 'view');
    const [row] = (await request(s.app).get('/api/mcp/keys').set('Cookie', s.cookie('view')).expect(200)).body.keys as { id: string }[];
    await rpc(s, own, 'ping').expect(200);
    await request(s.app).post(`/api/mcp/keys/${row!.id}/revoke`).set('Cookie', s.cookie('view')).expect(200);
    await rpc(s, own, 'ping').expect(401);
  });

  it('stops every key when the admin switches keys or MCP off', async () => {
    const t = await stack();
    await switchOn(t);
    const own = await keyFor(t, 'view');
    await switchOn(t, { keys_allowed: false });
    await rpc(t, own, 'ping').expect(401);
    await switchOn(t, { keys_allowed: true, enabled: false });
    await rpc(t, own, 'ping').expect(404);
  });
});

describe('a key follows its person in PS-01', () => {
  const answering = (verdict: () => SessionVerdict): SessionCheck => async () => verdict();

  it('is revoked when PS-01 says the person is gone', async () => {
    let verdict: SessionVerdict = { status: 'valid', access: 'view' };
    const s = await stack({ checkSession: answering(() => verdict) });
    await switchOn(s);
    const own = await keyFor(s, 'view');
    s.db.prepare('UPDATE mcp_keys SET checked_at = 0').run();
    await rpc(s, own, 'ping').expect(200);
    verdict = { status: 'ended' };
    s.db.prepare('UPDATE mcp_keys SET checked_at = 0').run();
    await rpc(s, own, 'ping').expect(401);
    expect(s.db.prepare('SELECT revoked_by FROM mcp_keys').get()).toEqual({ revoked_by: 'ps-01' });
  });

  it('ends with the sessions the person ended in PS-01 since it was made', async () => {
    let verdict: SessionVerdict = { status: 'valid', access: 'view', signedOutAt: Date.now() - 60_000 };
    const s = await stack({ checkSession: answering(() => verdict) });
    await switchOn(s);
    const own = await keyFor(s, 'view');
    s.db.prepare('UPDATE mcp_keys SET checked_at = 0').run();
    await rpc(s, own, 'ping').expect(200);
    verdict = { status: 'valid', access: 'view', signedOutAt: Date.now() + 60_000 };
    s.db.prepare('UPDATE mcp_keys SET checked_at = 0').run();
    await rpc(s, own, 'ping').expect(401);
  });

  it('ends when its person signs out everywhere here', async () => {
    const s = await stack();
    await switchOn(s);
    const own = await keyFor(s, 'view');
    await rpc(s, own, 'ping').expect(200);
    const res = await request(s.app).post('/api/sessions/sign-out-everywhere').set('Cookie', s.cookie('view')).expect(200);
    expect(res.body.keys_revoked).toBe(1);
    await rpc(s, own, 'ping').expect(401);
  });

  it('works at the lower of its scope and the person’s level now', async () => {
    let verdict: SessionVerdict = { status: 'valid', access: 'edit' };
    const s = await stack({ checkSession: answering(() => verdict) });
    await switchOn(s);
    const own = await keyFor(s, 'edit', 'edit');
    verdict = { status: 'unreachable' };
    s.db.prepare('UPDATE mcp_keys SET checked_at = 0').run();
    // PS-01 silent for longer than the grace: refused until it answers again.
    await rpc(s, own, 'ping').expect(401);
    verdict = { status: 'valid', access: 'view' };
    await rpc(s, own, 'ping').expect(200);
    expect(s.db.prepare('SELECT level FROM mcp_keys').get()).toEqual({ level: 'view' });
  });
});

describe('a PS-01 delegation stands for its person, reading only', () => {
  const token = `dlg.${'a'.repeat(24)}.${'B'.repeat(43)}`;
  // PS-01 as a stand-in: valid for the demo person (test/fixture.ts) at `edit`, anything else is not.
  const ps01: SessionCheck = async (link) =>
    link.kind === 'delegation' && link.token === token ? { status: 'valid', access: 'edit', actor: mcpActor } : { status: 'ended' };

  it('is asked about at PS-01, works without personal keys, and offers only reading tools', async () => {
    const s = await stack({ checkSession: ps01, seed: true });
    await switchOn(s, { enabled: true, keys_allowed: false });
    const { tools } = (await rpc(s, token, 'tools/list').expect(200)).body.result as { tools: { annotations: { readOnlyHint: boolean } }[] };
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) expect(tool.annotations.readOnlyHint).toBe(true);
    const first = MCP_TOOLS.find((t) => levelOfTool(t, accessPolicy) === 'view')!;
    const called = await rpc(s, token, 'tools/call', { name: first.name, arguments: first.example }).expect(200);
    expect(called.body.result.isError).toBe(false);
    const calls = (await request(s.app).get('/api/mcp/calls').set('Cookie', manage(s)).expect(200)).body.calls as { actor: string; key_id: string }[];
    expect(calls[0]).toMatchObject({ actor: mcpActor, key_id: `dlg:${'a'.repeat(24)}` });
  });

  it('neither lists nor calls a writing tool, though it is switched on and its person may edit', async () => {
    // No module has a writing tool yet; the first one must not be a delegation's.
    const db = openDb(':memory:');
    const sessions = openSessions(db, auth);
    const booked: string[] = [];
    const app = express();
    app.use(express.json());
    app.use('/api', requireAuth(sessions));
    app.post('/api/bookings', (_req, res) => {
      booked.push(res.locals.actor as string);
      res.status(201).json({ ok: true });
    });
    const tool: McpTool = { name: 'x_book', title: 'Book', description: 'Writes one booking and answers with it.', route: 'POST /api/bookings', inputSchema: { type: 'object' }, example: {} };
    mountMcp(app, { db, sessions, cookieName: COOKIE_NAME, policy: accessPolicy, tools: [tool], server: MCP_SERVER, allowed: true, check: ps01 });
    const s: Stack = { app, db, cookie: (access, actor = 'ada@example') => `${COOKIE_NAME}=${sessions.create(actor, access)}` };
    await switchOn(s, { enabled: true, keys_allowed: true, write_tools: [tool.name] });

    expect((await rpc(s, token, 'tools/list').expect(200)).body.result.tools).toEqual([]);
    const refused = await rpc(s, token, 'tools/call', { name: tool.name, arguments: {} }).expect(200);
    expect(refused.body.error).toMatchObject({ code: -32602 });
    expect(booked).toEqual([]);
  });

  it('is refused when PS-01 does not vouch for it, or there is no PS-01', async () => {
    const s = await stack({ checkSession: ps01 });
    await switchOn(s);
    await rpc(s, `dlg.${'c'.repeat(24)}.${'B'.repeat(43)}`, 'ping').expect(401);
    const alone = await stack();
    await switchOn(alone);
    await rpc(alone, token, 'ping').expect(401);
  });

  it('is nothing while the admin has the server switched off', async () => {
    const s = await stack({ checkSession: ps01 });
    await rpc(s, token, 'ping').expect(404);
  });
});
