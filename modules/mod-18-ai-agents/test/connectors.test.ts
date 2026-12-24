import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type Database from 'better-sqlite3';
import { IdentityClient, type ModelChatInput, type ModelChatResult } from '@0815software/platform-clients';
import { createApp as createIdentityApp } from '../../../platform/ps-01-identity/server/app.js';
import { openDb as openIdentityDb } from '../../../platform/ps-01-identity/server/db.js';
import { seed as seedIdentity } from '../../../platform/ps-01-identity/server/seed.js';
import { serviceCaller } from '../../../platform/ps-01-identity/server/callers.js';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { createConnectors, stackClient, type Connectors } from '../server/connectors.js';
import { createRunner } from '../server/runs.js';
import type { ModelGateway } from '../server/ai.js';

/**
 * The 0815 modules as actions, end to end with a REAL PS-01: MOD-18 asks it
 * for a delegation, and a module's MCP endpoint (a stand-in here, doing what
 * server/mcp.ts does: ask PS-01 who the token stands for, in this module) only
 * answers for the person and the modules the delegation names.
 */

const auth: AuthConfig = { username: 'admin', password: 'x', secret: 'agents-secret', ttlHours: 1, secureCookie: false };
const servers: Server[] = [];
let identityUrl = '';
let inventoryUrl = '';
let identityOwner = '';
const seen: { tool: string; person: string; client?: string }[] = [];

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A module's /mcp, reduced to what matters here: PS-01 decides who is asking. */
function fakeModule(slug: string): express.Express {
  const app = express();
  app.use(express.json());
  const identity = new IdentityClient({ baseUrl: identityUrl, timeoutMs: 5_000 });
  app.post('/mcp', async (req, res) => {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    const verdict = await identity.verifyDelegation(token, slug);
    if (!verdict.valid) return void res.status(401).json({ error: 'Authentication required' });
    const may = verdict.permissions.some((p) => p === 'platform:admin' || p.startsWith(`module:${slug}:`));
    const { id, method, params } = req.body as { id: number; method: string; params: { name?: string } };
    if (method === 'tools/list') {
      return void res.json({ jsonrpc: '2.0', id, result: { tools: may ? [{ name: 'stock_low', title: 'Unter Mindestbestand', description: 'Articles below their reorder point', inputSchema: { type: 'object' } }] : [] } });
    }
    if (method === 'tools/call') {
      if (!may || params.name !== 'stock_low') return void res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
      seen.push({ tool: params.name, person: verdict.email, client: req.headers['user-agent'] });
      return void res.json({ jsonrpc: '2.0', id, result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ low: [{ sku: 'A-1', available: 2 }] }) }] } });
    }
    res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } });
  });
  return app;
}

beforeAll(async () => {
  const idDb = openIdentityDb(':memory:');
  await seedIdentity(idDb);
  const identityApp = createIdentityApp({ db: idDb, session: { secret: 'id-secret', ttlHours: 1, secureCookie: false }, callers: [serviceCaller('mod-18-ai-agents', 'agents-token', ['delegation'])] });
  identityUrl = await listen(identityApp);
  identityOwner = (await request(identityApp).post('/api/login').send({ org_slug: 'acme', email: 'owner@acme.test', password: 'demo-owner' })).body.token;
  inventoryUrl = await listen(fakeModule('inventory-management'));
});

afterAll(() => {
  for (const s of servers) s.close();
});

function stack(): { db: Database.Database; app: express.Express; connectors: Connectors; drain: () => Promise<void>; cookie: (who: string) => string; admin: string } {
  const db = openDb(':memory:');
  const identity = new IdentityClient({ baseUrl: identityUrl, serviceToken: 'agents-token', timeoutMs: 5_000 });
  const connectors = createConnectors({
    db,
    secret: auth.secret,
    modules: [
      { slug: 'inventory-management', label: 'Lager', url: inventoryUrl },
      // In the stack, switched off or down: the rest still works.
      { slug: 'crm-lite', label: 'CRM', url: 'http://127.0.0.1:9' },
    ],
    delegator: {
      issue: async (input) => {
        const { delegation, token } = await identity.issueDelegation({ org_slug: 'acme', ...input });
        return { id: delegation.id, token };
      },
      revoke: async (id) => void (await identity.revokeDelegation(id)),
    },
  });
  // Calls the first action once, then reports what it saw.
  const gateway: ModelGateway = {
    real: true,
    async models() {
      return [{ id: 7, label: 'Firmenmodell', personal_data: true, supports_tools: true, demo: false }];
    },
    async chat(input: ModelChatInput): Promise<ModelChatResult> {
      const base = { id: 1, model_id: 7, provider: 'mock' as const, model: 'm', usage: { prompt_tokens: 1, completion_tokens: 1 }, cost_microcents: 0 };
      const last = input.messages[input.messages.length - 1]!;
      if (last.role === 'user' && input.tools?.length) return { ...base, text: '', tool_calls: [{ id: 'c1', name: input.tools[0]!.name, arguments: {} }], stop_reason: 'tool_calls' };
      return { ...base, text: `Gesehen: ${input.messages.filter((m) => m.role === 'tool').map((m) => m.content).join(' | ')}`, tool_calls: [], stop_reason: 'end' };
    },
  };
  const runner = createRunner({ db, gateway, tools: connectors });
  const app = createApp({ db, auth, gateway, runner, connectors });
  const sessions = openSessions(db, auth);
  return { db, app, connectors, drain: () => runner.drain(), cookie: (who) => `${COOKIE_NAME}=${sessions.create(who, 'edit')}`, admin: `${COOKIE_NAME}=${sessions.create('admin@acme.test', 'manage')}` };
}

/** What the admin does at set-up: switch each module on for agents, deliberately. */
async function switchOn(s: ReturnType<typeof stack>, ...slugs: string[]): Promise<void> {
  for (const slug of slugs) await request(s.app).put(`/api/agent-modules/${slug}`).set('Cookie', s.admin).send({ enabled: true }).expect(200);
}

const agent = (tools: string[]) => ({ title: 'Lager', goal: 'Was ist knapp?', instructions: '', model_id: 7, tools, run_budget_cents: null, default_schedule: { kind: 'manual' } });

describe('0815 modules as actions', () => {
  it('lists what the modules offer the person, and says which did not answer', async () => {
    const s = stack();
    await switchOn(s, 'inventory-management', 'crm-lite');
    const res = await request(s.app).get('/api/actions').set('Cookie', s.cookie('owner@acme.test')).expect(200);
    expect(res.body.available).toBe(true);
    expect(res.body.actions).toEqual([expect.objectContaining({ name: 'inventory-management.stock_low', module_label: 'Lager' })]);
    expect(res.body.problems).toEqual([expect.stringMatching(/CRM is not reachable/)]);
    // The list's delegation is ended as soon as it was read.
    const listed = await fetch(`${identityUrl}/api/delegations?org_slug=acme`, { headers: { 'X-Service-Token': 'agents-token' } });
    const left = (await listed.json()) as { delegations: { revoked_at: string | null }[] };
    expect(left.delegations.every((d) => d.revoked_at !== null)).toBe(true);
  });

  it('runs an action as the run’s person, through a delegation naming only that module', async () => {
    const s = stack();
    await switchOn(s, 'inventory-management', 'crm-lite');
    const created = await request(s.app).post('/api/agents').set('Cookie', s.cookie('owner@acme.test')).send(agent(['inventory-management.stock_low'])).expect(201);
    const run = await request(s.app).post(`/api/executions/${created.body.execution.id}/run`).set('Cookie', s.cookie('owner@acme.test')).send({}).expect(202);
    await s.drain();
    const detail = (await request(s.app).get(`/api/runs/${run.body.run.id}`).set('Cookie', s.cookie('owner@acme.test')).expect(200)).body.run;
    expect(detail.status).toBe('succeeded');
    expect(detail.steps.map((x: { name: string }) => x.name)).toContain('inventory-management.stock_low');
    // The module's call log shows MOD-18, not Node's default "node".
    expect(seen.at(-1)).toEqual({ tool: 'stock_low', person: 'owner@acme.test', client: 'MOD-18 AI agents' });

    const row = s.db.prepare('SELECT modules, token FROM execution_delegations').get() as { modules: string; token: string };
    expect(JSON.parse(row.modules)).toEqual(['inventory-management']);
    // Stored sealed, never as the bearer token itself.
    expect(row.token).not.toMatch(/^dlg\./);
  });

  it('refuses an action the person is not offered, and fails nothing when a person lost the module', async () => {
    const s = stack();
    await switchOn(s, 'inventory-management', 'crm-lite');
    // The member holds no inventory permission: the module offers them nothing.
    await request(s.app).post('/api/agents').set('Cookie', s.cookie('member@acme.test')).send(agent(['inventory-management.stock_low'])).expect(422);
    const owner = await request(s.app).post('/api/agents').set('Cookie', s.cookie('owner@acme.test')).send(agent(['inventory-management.stock_low'])).expect(201);
    await request(s.app).post(`/api/agents/${owner.body.agent.id}/publish`).set('Cookie', s.cookie('owner@acme.test')).expect(200);
    const used = await request(s.app).post(`/api/agents/${owner.body.agent.id}/use`).set('Cookie', s.cookie('member@acme.test')).expect(201);
    const run = await request(s.app).post(`/api/executions/${used.body.execution.id}/run`).set('Cookie', s.cookie('member@acme.test')).send({}).expect(202);
    await s.drain();
    const detail = (await request(s.app).get(`/api/runs/${run.body.run.id}`).set('Cookie', s.cookie('member@acme.test')).expect(200)).body.run;
    // A published agent never runs with its author's rights: no action for the member, and the report says so.
    expect(detail.status).toBe('succeeded');
    expect(detail.steps.map((x: { kind: string }) => x.kind)).toEqual(['model']);
    expect(detail.steps[0].input).toMatch(/Not available in this run: inventory-management\.stock_low/);
    void identityOwner;
  });
});

describe('the admin decides which modules agents may use', () => {
  it('offers nothing until a module is switched on, and only `manage` switches', async () => {
    const s = stack();
    const owner = s.cookie('owner@acme.test');
    expect((await request(s.app).get('/api/actions').set('Cookie', owner).expect(200)).body.actions).toEqual([]);
    const listed = (await request(s.app).get('/api/agent-modules').set('Cookie', owner).expect(200)).body.modules;
    expect(listed).toEqual([
      { slug: 'inventory-management', label: 'Lager', enabled: false, enabled_by: null, enabled_at: null },
      { slug: 'crm-lite', label: 'CRM', enabled: false, enabled_by: null, enabled_at: null },
    ]);
    expect((await request(s.app).put('/api/agent-modules/inventory-management').set('Cookie', owner).send({ enabled: true })).status).toBe(403);
    expect((await request(s.app).put('/api/agent-modules/no-such').set('Cookie', s.admin).send({ enabled: true })).status).toBe(404);
    expect((await request(s.app).put('/api/agent-modules/crm-lite').set('Cookie', s.admin).send({ enabled: 'yes' })).status).toBe(422);

    await switchOn(s, 'inventory-management');
    const actions = (await request(s.app).get('/api/actions').set('Cookie', owner).expect(200)).body;
    expect(actions.actions.map((a: { name: string }) => a.name)).toEqual(['inventory-management.stock_low']);
    // The CRM is off: not even asked, so no problem to report.
    expect(actions.problems).toEqual([]);
    const history = s.db.prepare('SELECT actor, slug, enabled FROM agent_module_history').all();
    expect(history).toEqual([{ actor: 'admin@acme.test', slug: 'inventory-management', enabled: 1 }]);
  });

  it('stops a running agent at its next step once the module is switched off', async () => {
    const s = stack();
    await switchOn(s, 'inventory-management');
    const owner = s.cookie('owner@acme.test');
    const created = await request(s.app).post('/api/agents').set('Cookie', owner).send(agent(['inventory-management.stock_low'])).expect(201);
    await request(s.app).put('/api/agent-modules/inventory-management').set('Cookie', s.admin).send({ enabled: false }).expect(200);
    const run = await request(s.app).post(`/api/executions/${created.body.execution.id}/run`).set('Cookie', owner).send({}).expect(202);
    await s.drain();
    const detail = (await request(s.app).get(`/api/runs/${run.body.run.id}`).set('Cookie', owner).expect(200)).body.run;
    expect(detail.steps.map((x: { kind: string }) => x.kind)).toEqual(['model']);
    expect(detail.steps[0].input).toMatch(/Not available in this run: inventory-management\.stock_low/);
    // And a call through a delegation issued before the switch is refused here, not only at the module.
    await expect(s.connectors.call({ executionId: created.body.execution.id, person: 'owner@acme.test' } as never, 'inventory-management.stock_low', {})).rejects.toThrow(/not switched on for agents/);
    expect(s.db.prepare('SELECT enabled FROM agent_module_history ORDER BY id').all()).toEqual([{ enabled: 1 }, { enabled: 0 }]);
  });
});

describe('how MOD-18 names itself to a module', () => {
  it('keeps the app’s name and "via MOD-18" within the 120 characters a module logs', () => {
    expect(stackClient('Claude')).toBe('Claude via MOD-18');
    const long = stackClient('x'.repeat(300));
    expect(long).toHaveLength(120);
    expect(long.endsWith(' via MOD-18')).toBe(true);
  });
});
