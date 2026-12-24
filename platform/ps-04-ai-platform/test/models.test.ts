import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createApp, type AppOptions } from '../server/app.js';
import { openDb } from '../server/db.js';
import type { AuthConfig } from '../server/auth.js';
import type { FetchLike } from '../server/providers/index.js';
import { serviceCaller } from '../server/callers.js';
import { complete, listVendorModels, type Endpoint } from '../server/providers/wire.js';
import { minimalInstance, schemaProblem, validate } from '../server/schema.js';

/**
 * Model connections, approved models, and calls that name one (server/models.ts).
 * Offline: every vendor answer here is a recorded shape from its API docs.
 */

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('mod-18-ai-agents', 'agents-token', ['chat']), serviceCaller('mod-04-invoice-billing', 'billing-token', ['extract'])],
};
const agents = { 'X-Service-Token': 'agents-token' };
const key = Buffer.from('11'.repeat(32), 'hex');

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

/** A vendor double: records what was sent, answers what the test says. */
function vendor(answer: (url: string, body: Record<string, unknown> | null) => { status?: number; json: unknown } | Error) {
  const sent: Sent[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    sent.push({ url, method: init.method, headers: init.headers, body });
    const a = answer(url, body);
    if (a instanceof Error) throw a;
    const status = a.status ?? 200;
    return { ok: status < 300, status, json: async () => a.json };
  };
  return { sent, fetchImpl };
}

let db: Database.Database;

function makeApp(extra: Partial<AppOptions> = {}): Express {
  return createApp({ db, auth, encryptionKey: key, ...extra });
}
async function admin(app: Express): Promise<{ Authorization: string }> {
  const token = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body.token as string;
  return { Authorization: `Bearer ${token}` };
}

async function mockModel(app: Express, extra: Record<string, unknown> = {}) {
  const a = await admin(app);
  const conn = await request(app).post('/api/connections').set(a).send({ kind: 'mock', name: 'Demo' });
  expect(conn.status).toBe(201);
  const model = await request(app)
    .post('/api/models')
    .set(a)
    .send({ connection_id: conn.body.connection.id, model: 'mock-chat-001', label: 'Demo', supports_tools: true, ...extra });
  expect(model.status).toBe(201);
  return { a, connectionId: conn.body.connection.id as number, modelId: model.body.model.id as number };
}

const lookupTool = {
  name: 'stock_low',
  description: 'Products below their reorder point.',
  input_schema: { type: 'object', properties: { warehouse: { type: 'string', minLength: 1 } }, required: ['warehouse'], additionalProperties: false },
};

beforeEach(() => {
  db = openDb(':memory:');
});

describe('only the admin connects vendors and approves models', () => {
  it('refuses callers and strangers on every admin route', async () => {
    const app = makeApp();
    for (const [method, path] of [
      ['get', '/api/connections'],
      ['post', '/api/connections'],
      ['patch', '/api/connections/1'],
      ['get', '/api/connections/1/models'],
      ['get', '/api/models/all'],
      ['post', '/api/models'],
      ['patch', '/api/models/1'],
      ['get', '/api/model-changes'],
    ] as const) {
      expect((await request(app)[method](path).send({})).status, `${method} ${path}`).toBe(401);
      expect((await request(app)[method](path).set(agents).send({})).status, `${method} ${path} as a machine`).toBe(401);
    }
  });

  it('shows callers only usable approved models, and nothing about keys', async () => {
    const app = makeApp();
    const { a, modelId } = await mockModel(app);
    const seen = await request(app).get('/api/models').set(agents);
    expect(seen.status).toBe(200);
    expect(seen.body.models.map((m: { id: number }) => m.id)).toEqual([modelId]);
    expect(JSON.stringify(seen.body)).not.toMatch(/key_enc|api_key/);

    await request(app).patch(`/api/models/${modelId}`).set(a).send({ withdrawn: true });
    expect((await request(app).get('/api/models').set(agents)).body.models).toEqual([]);
    expect((await request(app).get('/api/models/all').set(a)).body.models[0].withdrawn).toBe(true);
  });
});

describe('connections', () => {
  it('stores a key only encrypted and never returns it', async () => {
    const app = makeApp();
    const a = await admin(app);
    const secret = 'sk-test-0123456789abcdefWXYZ';
    const res = await request(app).post('/api/connections').set(a).send({ kind: 'openai', name: 'OpenAI Firma', api_key: secret });
    expect(res.status).toBe(201);
    expect(res.body.connection.key).toEqual({ set: true, ends_with: 'WXYZ' });
    expect(res.body.connection.source).toBe('admin');
    const row = db.prepare('SELECT key_enc FROM model_connections WHERE id = ?').get(res.body.connection.id) as { key_enc: string };
    expect(row.key_enc).not.toContain(secret);
    expect(row.key_enc).toMatch(/^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
    const listed = await request(app).get('/api/connections').set(a);
    expect(JSON.stringify(listed.body)).not.toContain(secret);
    const changes = await request(app).get('/api/model-changes').set(a);
    expect(JSON.stringify(changes.body)).not.toContain(secret);
  });

  it('asks each kind for what it needs', async () => {
    const app = makeApp();
    const a = await admin(app);
    const field = async (send: Record<string, unknown>) =>
      (await request(app).post('/api/connections').set(a).send(send)).body.details?.map((d: { field: string }) => d.field);
    expect(await field({ kind: 'anthropic', name: 'A' })).toEqual(['api_key']);
    expect(await field({ kind: 'openai-compatible', name: 'B' })).toEqual(['base_url']);
    expect(await field({ kind: 'ollama', name: 'C' })).toEqual(['base_url']);
    expect(await field({ kind: 'mock', name: 'D', api_key: 'x' })).toEqual(['kind']);
    expect(await field({ kind: 'copilot', name: 'E' })).toEqual(['kind']);
    expect(await field({ kind: 'openai-compatible', name: 'F', base_url: 'https://user:pw@llm.example' })).toEqual(['base_url']);
    // A compatible endpoint without a key is fine (LM Studio, vLLM in the house).
    expect((await request(app).post('/api/connections').set(a).send({ kind: 'openai-compatible', name: 'G', base_url: 'https://llm.example/v1' })).status).toBe(201);
    expect((await request(app).post('/api/connections').set(a).send({ kind: 'mock', name: 'G' })).status).toBe(409);
  });

  it('refuses a URL into the private network unless the operator allowed its host', async () => {
    const resolveHost = async (host: string) => (host === 'llm.intern' ? ['10.0.0.7'] : ['93.184.216.34']);
    const blocked = makeApp({ egress: { mode: 'block', allowHosts: new Set() }, resolveHost });
    const a = await admin(blocked);
    const res = await request(blocked).post('/api/connections').set(a).send({ kind: 'ollama', name: 'Intern', base_url: 'http://llm.intern:11434' });
    expect(res.status).toBe(422);
    expect(res.body.details[0].message).toMatch(/internal address.*EGRESS_ALLOW_HOSTS/);
    for (const url of ['http://169.254.169.254/latest', 'http://127.0.0.1:11434']) {
      expect((await request(blocked).post('/api/connections').set(a).send({ kind: 'ollama', name: url, base_url: url })).status, url).toBe(422);
    }

    db = openDb(':memory:');
    const allowed = makeApp({ egress: { mode: 'block', allowHosts: new Set(['llm.intern']) }, resolveHost });
    const b = await admin(allowed);
    expect((await request(allowed).post('/api/connections').set(b).send({ kind: 'ollama', name: 'Intern', base_url: 'http://llm.intern:11434' })).status).toBe(201);
  });

  it('turns the old variables into connections, changed only in the environment', async () => {
    const app = makeApp({ anthropicApiKey: 'sk-ant-env-key-1234', anthropicModel: 'claude-sonnet-5', ollamaBaseUrl: 'http://localhost:11434' });
    const a = await admin(app);
    const conns = (await request(app).get('/api/connections').set(a)).body.connections as { id: number; kind: string; source: string; key: unknown; available: boolean }[];
    expect(conns.map((c) => [c.kind, c.source, c.available])).toEqual([
      ['anthropic', 'env', true],
      ['ollama', 'env', true],
    ]);
    expect(conns[0]!.key).toEqual({ set: true, ends_with: '1234' });
    expect((db.prepare('SELECT key_enc FROM model_connections WHERE env_key = ?').get('anthropic') as { key_enc: string | null }).key_enc).toBeNull();
    expect((await request(app).patch(`/api/connections/${conns[0]!.id}`).set(a).send({ api_key: 'other' })).status).toBe(409);
    expect((await request(app).patch(`/api/connections/${conns[0]!.id}`).set(a).send({ disabled: true })).body.connection.available).toBe(false);

    // A restart without the variable: the connection stays (models refer to
    // it) but cannot be used, and its models are not offered.
    await request(app).patch(`/api/connections/${conns[0]!.id}`).set(a).send({ disabled: false });
    await request(app).post('/api/models').set(a).send({ connection_id: conns[0]!.id, model: 'claude-sonnet-5', label: 'Claude' });
    const restarted = makeApp();
    const r = await admin(restarted);
    const after = (await request(restarted).get('/api/connections').set(r)).body.connections as { kind: string; available: boolean }[];
    expect(after.find((c) => c.kind === 'anthropic')!.available).toBe(false);
    expect((await request(restarted).get('/api/models').set(agents)).body.models).toEqual([]);
  });

  it('reads the models a vendor offers, for the admin to approve from', async () => {
    const { fetchImpl, sent } = vendor((url) => (url.endsWith('/models') ? { json: { data: [{ id: 'mistral-large-latest' }, { id: 'open-mixtral-8x22b' }] } } : new Error('unexpected')));
    const app = makeApp({ fetchImpl });
    const a = await admin(app);
    const conn = await request(app).post('/api/connections').set(a).send({ kind: 'openai-compatible', name: 'Mistral', base_url: 'https://api.mistral.ai/v1/', api_key: 'mk-1' });
    const res = await request(app).get(`/api/connections/${conn.body.connection.id}/models`).set(a);
    expect(res.status).toBe(200);
    expect(res.body.models.map((m: { id: string }) => m.id)).toEqual(['mistral-large-latest', 'open-mixtral-8x22b']);
    expect(sent[0]).toMatchObject({ url: 'https://api.mistral.ai/v1/models', method: 'GET' });
    expect(sent[0]!.headers.authorization).toBe('Bearer mk-1');
  });
});

describe('approved models', () => {
  it('approves once per connection and model, and records who did what', async () => {
    const app = makeApp();
    const { a, connectionId, modelId } = await mockModel(app, { input_cents_per_mtok: 300, output_cents_per_mtok: 1500, monthly_budget_cents: 5000, personal_data: true });
    expect((await request(app).post('/api/models').set(a).send({ connection_id: connectionId, model: 'mock-chat-001', label: 'Again' })).status).toBe(409);
    const bad = await request(app).post('/api/models').set(a).send({ connection_id: connectionId, model: 'x', label: 'X', input_cents_per_mtok: -1, personal_data: 'yes' });
    expect(bad.status).toBe(422);
    expect(bad.body.details.map((d: { field: string }) => d.field).sort()).toEqual(['input_cents_per_mtok', 'personal_data']);
    await request(app).patch(`/api/models/${modelId}`).set(a).send({ monthly_budget_cents: null });

    const changes = (await request(app).get('/api/model-changes').set(a)).body.changes as { actor: string; action: string; subject: string }[];
    expect(changes.map((c) => [c.actor, c.action, c.subject])).toEqual([
      ['admin', 'model.changed', `model:${modelId}`],
      ['admin', 'model.approved', `model:${modelId}`],
      ['admin', 'connection.created', `connection:${connectionId}`],
    ]);
    expect(() => db.prepare('UPDATE model_changes SET actor = ?').run('someone')).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM model_changes').run()).toThrow(/append-only/);
  });

  it('names a PS-01 admin by who they are', async () => {
    const identityFetch = async () => ({ ok: true, status: 200, json: async () => ({ valid: true, org_slug: 'acme', claims: { userId: 42 }, permissions: ['platform:admin'] }) });
    const app = createApp({ db, auth: { ...auth, identityUrl: 'http://ps01', identityOrg: 'acme' }, encryptionKey: key, identityFetch });
    const res = await request(app).post('/api/connections').set({ Authorization: 'Bearer ps01-session' }).send({ kind: 'mock', name: 'Demo' });
    expect(res.status).toBe(201);
    expect(res.body.connection.created_by).toBe('ps-01:user:42');
  });
});

describe('calling an approved model', () => {
  it('runs a whole tool loop on the mock: a call, then an answer', async () => {
    const app = makeApp();
    const { modelId } = await mockModel(app, { personal_data: true });
    const first = await request(app)
      .post('/api/chat/completions')
      .set(agents)
      .send({ model_id: modelId, actor: 'anna@example', messages: [{ role: 'user', content: 'What is low?' }], tools: [lookupTool] });
    expect(first.status).toBe(200);
    expect(first.body.stop_reason).toBe('tool_calls');
    expect(first.body.tool_calls).toEqual([{ id: 'call_1', name: 'stock_low', arguments: { warehouse: 'x' } }]);
    expect(validate(lookupTool.input_schema, first.body.tool_calls[0].arguments)).toEqual([]);

    const second = await request(app)
      .post('/api/chat/completions')
      .set(agents)
      .send({
        model_id: modelId,
        messages: [
          { role: 'user', content: 'What is low?' },
          { role: 'assistant', content: '', tool_calls: first.body.tool_calls },
          { role: 'tool', tool_call_id: 'call_1', content: '{"products":[]}' },
        ],
        tools: [lookupTool],
      });
    expect(second.body).toMatchObject({ stop_reason: 'end', tool_calls: [] });
    expect(second.body.text).toContain('[mock:mock-chat-001]');

    const logged = db.prepare('SELECT caller, approved_model_id, tool_calls FROM completions ORDER BY id').all() as { caller: string; approved_model_id: number; tool_calls: string | null }[];
    expect(logged[0]).toEqual({ caller: 'module:mod-18-ai-agents for anna@example', approved_model_id: modelId, tool_calls: JSON.stringify(first.body.tool_calls) });
  });

  it('answers a response_schema as checked JSON', async () => {
    const app = makeApp();
    const { modelId } = await mockModel(app);
    const schema = {
      type: 'object',
      properties: { name: { type: 'string', minLength: 3 }, schedule: { type: 'string', enum: ['daily', 'weekly'] }, steps: { type: 'array', items: { type: 'string' }, minItems: 1 } },
      required: ['name', 'schedule', 'steps'],
      additionalProperties: false,
    };
    const res = await request(app).post('/api/chat/completions').set(agents).send({ model_id: modelId, messages: [{ role: 'user', content: 'Draft the agent.' }], response_schema: schema });
    expect(res.status).toBe(200);
    expect(res.body.json).toEqual({ name: 'xxx', schedule: 'daily', steps: ['x'] });
    expect(validate(schema, res.body.json)).toEqual([]);
  });

  it('never falls back to the mock: a failing vendor is a 502 with its reason', async () => {
    const { fetchImpl } = vendor((url) =>
      url.includes('down') ? new Error('connect ECONNREFUSED') : { status: 401, json: { error: { message: 'Incorrect API key provided' } } },
    );
    const app = makeApp({ fetchImpl });
    const a = await admin(app);
    for (const [name, base, expected] of [
      ['Wrong key', 'https://llm.example/v1', /answered HTTP 401: Incorrect API key provided/],
      ['Down', 'https://down.example/v1', /could not be reached: connect ECONNREFUSED/],
    ] as const) {
      const conn = await request(app).post('/api/connections').set(a).send({ kind: 'openai-compatible', name, base_url: base, api_key: 'k' });
      const model = await request(app).post('/api/models').set(a).send({ connection_id: conn.body.connection.id, model: 'm', label: name });
      const res = await request(app).post('/api/chat/completions').set(agents).send({ model_id: model.body.model.id, messages: [{ role: 'user', content: 'hi' }] });
      expect(res.status, name).toBe(502);
      expect(res.body.error).toMatch(expected);
      expect(JSON.stringify(res.body)).not.toContain('[mock:');
    }
    expect((await request(app).post('/api/chat/completions').set(agents).send({ model_id: 999, messages: [{ role: 'user', content: 'hi' }] })).status).toBe(404);
  });

  it('refuses what the admin did not allow', async () => {
    const app = makeApp();
    const { a, connectionId, modelId } = await mockModel(app, { supports_tools: false });
    const ask = (extra: Record<string, unknown>) =>
      request(app).post('/api/chat/completions').set(agents).send({ model_id: modelId, messages: [{ role: 'user', content: 'hi' }], ...extra });
    expect((await ask({ tools: [lookupTool] })).status).toBe(422);
    expect((await ask({ personal_data: true })).body.error).toBe('This model is not approved for personal data');
    await request(app).patch(`/api/connections/${connectionId}`).set(a).send({ disabled: true });
    expect((await ask({})).status).toBe(409);
    await request(app).patch(`/api/connections/${connectionId}`).set(a).send({ disabled: false });
    await request(app).patch(`/api/models/${modelId}`).set(a).send({ withdrawn: true });
    expect((await ask({})).body.error).toBe('The admin withdrew this model');
    // A caller granted only extraction does not get to chat at all.
    expect((await request(app).post('/api/chat/completions').set({ 'X-Service-Token': 'billing-token' }).send({ model_id: modelId, messages: [] })).status).toBe(403);
  });

  it('checks what it is sent before spending anything', async () => {
    const { fetchImpl, sent } = vendor(() => ({ json: {} }));
    const app = makeApp({ fetchImpl });
    const { modelId } = await mockModel(app);
    const fields = async (extra: Record<string, unknown>) =>
      ((await request(app).post('/api/chat/completions').set(agents).send({ model_id: modelId, ...extra })).body.details ?? []).map((d: { field: string }) => d.field);
    expect(await fields({ messages: [] })).toEqual(['messages']);
    expect(await fields({ messages: [{ role: 'tool', content: 'x' }] })).toEqual(['messages[0]']);
    expect(await fields({ messages: [{ role: 'user', content: 'x' }], tools: [{ ...lookupTool, name: 'bad name' }] })).toEqual(['tools[0]']);
    expect(await fields({ messages: [{ role: 'user', content: 'x' }], tools: [{ ...lookupTool, input_schema: { type: 'object', $ref: '#/x' } }] })).toEqual(['tools[0].input_schema']);
    expect(await fields({ messages: [{ role: 'user', content: 'x' }], tools: [lookupTool], tool_choice: { name: 'other' } })).toEqual(['tool_choice']);
    expect(await fields({ messages: [{ role: 'user', content: 'x' }], tools: [lookupTool], response_schema: { type: 'object' } })).toEqual(['response_schema']);
    expect(await fields({ messages: [{ role: 'user', content: 'x' }], max_tokens: 0, temperature: 3 })).toEqual(['max_tokens', 'temperature']);
    expect(sent).toEqual([]);
    expect((db.prepare('SELECT COUNT(*) AS n FROM completions').get() as { n: number }).n).toBe(0);
  });

  it('prices every call and stops at the monthly budget', async () => {
    let at = Date.parse('2026-12-07T10:00:00Z');
    const { fetchImpl } = vendor(() => ({ json: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 500 } } }));
    const app = makeApp({ fetchImpl, now: () => at });
    const a = await admin(app);
    const conn = await request(app).post('/api/connections').set(a).send({ kind: 'openai', name: 'OpenAI', api_key: 'k' });
    // €3 / €15 per million tokens: a call of 1000 in + 500 out costs 0.3 + 0.75 = 1.05 cents.
    const model = await request(app)
      .post('/api/models')
      .set(a)
      .send({ connection_id: conn.body.connection.id, model: 'gpt-5', label: 'GPT', input_cents_per_mtok: 300, output_cents_per_mtok: 1500, monthly_budget_cents: 2 });
    const id = model.body.model.id as number;
    const call = () => request(app).post('/api/chat/completions').set(agents).send({ model_id: id, messages: [{ role: 'user', content: 'hi' }] });

    expect((await call()).body.cost_microcents).toBe(1_050_000);
    expect((await call()).status).toBe(200); // 1.05 spent: below 2
    const third = await call(); // 2.10 spent
    expect(third.status).toBe(409);
    expect(third.body.error).toBe('The monthly budget of this model is used up');
    expect((await request(app).get('/api/models/all').set(a)).body.models[0].spent_this_month_cents).toBe(3); // 2.1, rounded up

    // Spend is derived from the log by calendar month, so a new month starts at zero.
    at = Date.parse('2027-01-01T00:00:01Z');
    expect((await call()).status).toBe(200);
    expect((await request(app).get('/api/models/all').set(a)).body.models[0].spent_this_month_cents).toBe(2);
  });

  it('refuses an answer outside its schema, and still counts what it cost', async () => {
    const { fetchImpl } = vendor(() => ({ json: { choices: [{ message: { content: '```json\n{"name": 7}\n```' } }], usage: { prompt_tokens: 10, completion_tokens: 10 } } }));
    const app = makeApp({ fetchImpl });
    const a = await admin(app);
    const conn = await request(app).post('/api/connections').set(a).send({ kind: 'openai', name: 'OpenAI', api_key: 'k' });
    const model = await request(app).post('/api/models').set(a).send({ connection_id: conn.body.connection.id, model: 'gpt-5', label: 'GPT', input_cents_per_mtok: 100 });
    const res = await request(app)
      .post('/api/chat/completions')
      .set(agents)
      .send({ model_id: model.body.model.id, messages: [{ role: 'user', content: 'x' }], response_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } });
    expect(res.status).toBe(502);
    expect(res.body.details).toEqual([{ field: 'answer', message: '$.name: expected string, got integer' }]);
    expect((db.prepare('SELECT cost_microcents FROM completions').get() as { cost_microcents: number }).cost_microcents).toBe(1000);
  });

  it('answers a repeated idempotency key from the log, without a second vendor call', async () => {
    const { fetchImpl, sent } = vendor(() => ({ json: { choices: [{ message: { content: 'once' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } } }));
    const app = makeApp({ fetchImpl });
    const a = await admin(app);
    const conn = await request(app).post('/api/connections').set(a).send({ kind: 'openai', name: 'OpenAI', api_key: 'k' });
    const model = await request(app).post('/api/models').set(a).send({ connection_id: conn.body.connection.id, model: 'gpt-5', label: 'GPT' });
    const send = { model_id: model.body.model.id, messages: [{ role: 'user', content: 'x' }], idempotency_key: 'run-7-step-1' };
    const one = await request(app).post('/api/chat/completions').set(agents).send(send);
    const two = await request(app).post('/api/chat/completions').set(agents).send(send);
    expect(two.body).toEqual(one.body);
    expect(sent).toHaveLength(1);
    // Another question, or another caller, does not get this answer (a restored module counts its runs anew).
    const call = (body: object) => request(app).post('/api/chat/completions').set(agents).send(body);
    expect((await call({ ...send, messages: [{ role: 'user', content: 'y' }] })).status).toBe(409);
    expect((await call({ ...send, actor: 'somebody.else' })).status).toBe(409);
    expect(sent).toHaveLength(1);
    // The old path's keys and the new path's do not answer for each other.
    await request(app).post('/api/chat/completions').set(agents).send({ messages: [{ role: 'user', content: 'x' }], idempotency_key: 'legacy-1' });
    expect((await request(app).post('/api/chat/completions').set(agents).send({ ...send, idempotency_key: 'legacy-1' })).status).toBe(409);
  });

  it('tests an approved model with a structured answer, and says why it cannot give one', async () => {
    let answer: unknown = { content: [{ type: 'text', text: '{"ok":true}' }], stop_reason: 'end_turn' };
    const { fetchImpl } = vendor(() => ({ json: answer }));
    const app = makeApp({ fetchImpl });
    const a = await admin(app);
    const conn = await request(app).post('/api/connections').set(a).send({ kind: 'anthropic', name: 'Claude', api_key: 'k' });
    const model = await request(app).post('/api/models').set(a).send({ connection_id: conn.body.connection.id, model: 'claude-opus-5-6', label: 'Claude' });
    const path = `/api/models/${model.body.model.id}/test`;
    expect((await request(app).post(path).set(agents)).status).toBeGreaterThanOrEqual(401);
    expect((await request(app).post(path).set(a)).body).toEqual({ ok: true, error: null });
    answer = { content: [], stop_reason: 'refusal' };
    expect((await request(app).post(path).set(a)).body).toEqual({ ok: false, error: expect.stringContaining('declined') });
    answer = { content: [{ type: 'text', text: '{"o' }], stop_reason: 'max_tokens' };
    expect((await request(app).post(path).set(a)).body).toEqual({ ok: false, error: expect.stringContaining('cut off') });
  });

  it('keeps the old provider field working for callers that predate approved models', async () => {
    const app = makeApp();
    const res = await request(app).post('/api/chat/completions').set(agents).send({ messages: [{ role: 'user', content: 'hello' }] });
    expect(res.body.provider).toBe('mock');
  });
});

describe('every vendor, translated both ways', () => {
  const conversation = [
    { role: 'system' as const, content: 'You check stock.' },
    { role: 'user' as const, content: 'What is low in Wien?' },
    { role: 'assistant' as const, content: '', tool_calls: [{ id: 'toolu_1', name: 'stock_low', arguments: { warehouse: 'Wien' } }] },
    { role: 'tool' as const, tool_call_id: 'toolu_1', content: '{"products":[{"sku":"AC-4002"}]}' },
  ];

  async function roundTrip(endpoint: Endpoint, answer: unknown) {
    const { fetchImpl, sent } = vendor(() => ({ json: answer }));
    const result = await complete(endpoint, { model: 'm-1', messages: conversation, tools: [lookupTool], toolChoice: 'auto' }, fetchImpl);
    return { result, sent: sent[0]! };
  }

  it('Anthropic: tool_use and tool_result blocks, the key in x-api-key', async () => {
    const { result, sent } = await roundTrip(
      { kind: 'anthropic', baseUrl: null, apiKey: 'sk-ant' },
      {
        content: [
          { type: 'text', text: 'Checking Graz too.' },
          { type: 'tool_use', id: 'toolu_2', name: 'stock_low', input: { warehouse: 'Graz' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 120, output_tokens: 30 },
      },
    );
    expect(sent.url).toBe('https://api.anthropic.com/v1/messages');
    expect(sent.headers['x-api-key']).toBe('sk-ant');
    expect(sent.body).toMatchObject({
      system: 'You check stock.',
      tools: [{ name: 'stock_low', input_schema: lookupTool.input_schema }],
      tool_choice: { type: 'auto' },
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'What is low in Wien?' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'stock_low', input: { warehouse: 'Wien' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"products":[{"sku":"AC-4002"}]}' }] },
      ],
    });
    expect(result).toEqual({
      text: 'Checking Graz too.',
      toolCalls: [{ id: 'toolu_2', name: 'stock_low', arguments: { warehouse: 'Graz' } }],
      stopReason: 'tool_calls',
      usage: { prompt_tokens: 120, completion_tokens: 30 },
    });
  });

  const anthropic: Endpoint = { kind: 'anthropic', baseUrl: null, apiKey: 'k' };
  const ask = [{ role: 'user' as const, content: 'x' }];

  it('Anthropic: a response_schema goes as output_config.format, closed and without the bounds it refuses', async () => {
    const { fetchImpl, sent } = vendor(() => ({ json: { content: [{ type: 'text', text: 'Here it is.' }, { type: 'text', text: '{"n":3,"tags":["a"]}' }], stop_reason: 'end_turn' } }));
    const responseSchema = {
      type: 'object',
      properties: { n: { type: 'integer', minimum: 1, maximum: 9 }, tags: { type: 'array', minItems: 1, items: { type: 'string', maxLength: 5 } } },
      required: ['n'],
    };
    const result = await complete(anthropic, { model: 'claude-sonnet-5-6', messages: ask, responseSchema, temperature: 0 }, fetchImpl);
    expect(sent[0]!.body).toMatchObject({
      output_config: {
        format: {
          type: 'json_schema',
          schema: { type: 'object', properties: { n: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['n'], additionalProperties: false },
        },
      },
    });
    expect(JSON.stringify(sent[0]!.body)).not.toMatch(/minimum|minItems|maxLength|"tools"|"tool_choice"|"temperature"/);
    expect(result).toMatchObject({ text: '{"n":3,"tags":["a"]}', toolCalls: [], stopReason: 'end' });
    // An object open by design would come back empty: that one is asked for in words.
    await complete(anthropic, { model: 'claude-sonnet-5-6', messages: ask, responseSchema: { type: 'object', properties: { any: { type: 'object' } } } }, fetchImpl);
    expect(sent[1]!.body!.output_config).toBeUndefined();
    expect(sent[1]!.body!.system).toContain('JSON Schema');
  });

  it('Anthropic: temperature and a forced tool go only to the models that still take them', async () => {
    const { fetchImpl, sent } = vendor(() => ({ json: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' } }));
    for (const model of ['claude-opus-5-6', 'claude-haiku-5-5', 'claude-opus-4-8', 'claude-haiku-4-5', 'claude-opus-4-6']) {
      await complete(anthropic, { model, messages: ask, tools: [lookupTool], toolChoice: { name: 'stock_low' }, temperature: 0, maxTokens: 500 }, fetchImpl);
    }
    const bodies = sent.map((s) => s.body!);
    expect(bodies.map((b) => b.temperature)).toEqual([undefined, undefined, undefined, 0, 0]);
    expect(bodies.map((b) => (b.tool_choice as { type: string }).type)).toEqual(['auto', 'auto', 'auto', 'tool', 'tool']);
    expect(bodies[0]!.system).toContain('stock_low');
    // Thinking counts against the limit: the answer keeps the room its caller gave it.
    expect(bodies.map((b) => b.max_tokens)).toEqual([8500, 8500, 8500, 500, 500]);
  });

  it('tells a refusal and a cut-off answer from a finished one, and hands on no call of either', async () => {
    const anthropicSaid = (stop_reason: string) => ({ content: [{ type: 'tool_use', id: 't', name: 'stock_low', input: {} }], stop_reason });
    const openaiSaid = (finish_reason: string, message = {}) => ({ choices: [{ message: { content: null, tool_calls: [{ id: 'c', function: { name: 'stock_low', arguments: '{}' } }], ...message }, finish_reason }] });
    const geminiSaid = (finishReason: string) => ({ candidates: [{ content: { parts: [{ functionCall: { name: 'stock_low', args: {} } }] }, finishReason }] });
    const cases: [Endpoint['kind'], unknown, string][] = [
      ['anthropic', anthropicSaid('refusal'), 'refused'],
      ['anthropic', anthropicSaid('schema_enforcement_failed'), 'refused'],
      ['anthropic', anthropicSaid('max_tokens'), 'length'],
      ['anthropic', anthropicSaid('model_context_window_exceeded'), 'length'],
      ['anthropic', anthropicSaid('tool_use'), 'tool_calls'],
      ['openai', openaiSaid('content_filter'), 'refused'],
      ['openai', openaiSaid('stop', { refusal: 'I cannot help with that.' }), 'refused'],
      ['openai', openaiSaid('length'), 'length'],
      ['gemini', geminiSaid('SAFETY'), 'refused'],
      ['gemini', { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }, 'refused'],
      ['gemini', geminiSaid('MAX_TOKENS'), 'length'],
      ['ollama', { message: { content: 'half', tool_calls: [{ function: { name: 'stock_low', arguments: {} } }] }, done_reason: 'length' }, 'length'],
    ];
    for (const [kind, answer, stopReason] of cases) {
      const { fetchImpl } = vendor(() => ({ json: answer }));
      const result = await complete({ kind, baseUrl: kind === 'ollama' ? 'http://o' : null, apiKey: 'k' }, { model: 'claude-opus-5-6', messages: ask, tools: [lookupTool] }, fetchImpl);
      expect([kind, result.stopReason]).toEqual([kind, stopReason]);
      expect(result.toolCalls).toHaveLength(stopReason === 'tool_calls' ? 1 : 0);
    }
  });

  it('OpenAI and compatible: function tools, arguments as a JSON string', async () => {
    const { result, sent } = await roundTrip(
      { kind: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'gsk' },
      {
        choices: [{ message: { content: null, tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'stock_low', arguments: '{"warehouse":"Graz"}' } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 80, completion_tokens: 12 },
      },
    );
    expect(sent.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(sent.headers.authorization).toBe('Bearer gsk');
    expect(sent.body).toMatchObject({
      tools: [{ type: 'function', function: { name: 'stock_low', parameters: lookupTool.input_schema } }],
      tool_choice: 'auto',
      messages: [
        { role: 'system', content: 'You check stock.' },
        { role: 'user', content: 'What is low in Wien?' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'stock_low', arguments: '{"warehouse":"Wien"}' } }] },
        { role: 'tool', tool_call_id: 'toolu_1', content: '{"products":[{"sku":"AC-4002"}]}' },
      ],
    });
    expect(result).toEqual({ text: '', toolCalls: [{ id: 'call_9', name: 'stock_low', arguments: { warehouse: 'Graz' } }], stopReason: 'tool_calls', usage: { prompt_tokens: 80, completion_tokens: 12 } });
  });

  it('Gemini: functionCall and functionResponse by name, the key in a header', async () => {
    const { result, sent } = await roundTrip(
      { kind: 'gemini', baseUrl: null, apiKey: 'AIza' },
      {
        candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'stock_low', args: { warehouse: 'Graz' } } }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 8 },
      },
    );
    expect(sent.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/m-1:generateContent');
    expect(sent.url).not.toContain('AIza');
    expect(sent.headers['x-goog-api-key']).toBe('AIza');
    expect(sent.body).toMatchObject({
      systemInstruction: { parts: [{ text: 'You check stock.' }] },
      tools: [{ functionDeclarations: [{ name: 'stock_low', parametersJsonSchema: lookupTool.input_schema }] }],
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      contents: [
        { role: 'user', parts: [{ text: 'What is low in Wien?' }] },
        { role: 'model', parts: [{ functionCall: { name: 'stock_low', args: { warehouse: 'Wien' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'stock_low', response: { content: '{"products":[{"sku":"AC-4002"}]}' } } }] },
      ],
    });
    expect(result).toEqual({ text: '', toolCalls: [{ id: 'call_1', name: 'stock_low', arguments: { warehouse: 'Graz' } }], stopReason: 'tool_calls', usage: { prompt_tokens: 50, completion_tokens: 8 } });
  });

  it('Ollama: arguments as objects, an answer schema as format', async () => {
    const { result, sent } = await roundTrip(
      { kind: 'ollama', baseUrl: 'http://llm.intern:11434', apiKey: null },
      { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'stock_low', arguments: { warehouse: 'Graz' } } }] }, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 },
    );
    expect(sent.url).toBe('http://llm.intern:11434/api/chat');
    expect(sent.body).toMatchObject({
      stream: false,
      messages: [
        { role: 'system', content: 'You check stock.' },
        { role: 'user', content: 'What is low in Wien?' },
        { role: 'assistant', content: '', tool_calls: [{ function: { name: 'stock_low', arguments: { warehouse: 'Wien' } } }] },
        { role: 'tool', content: '{"products":[{"sku":"AC-4002"}]}' },
      ],
    });
    expect(result).toEqual({ text: '', toolCalls: [{ id: 'call_1', name: 'stock_low', arguments: { warehouse: 'Graz' } }], stopReason: 'tool_calls', usage: { prompt_tokens: 40, completion_tokens: 9 } });
  });

  it('lists vendor models from each API shape', async () => {
    const shapes: [Endpoint, unknown, string[]][] = [
      [{ kind: 'anthropic', baseUrl: null, apiKey: 'k' }, { data: [{ id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5' }] }, ['claude-sonnet-5']],
      [{ kind: 'gemini', baseUrl: null, apiKey: 'k' }, { models: [{ name: 'models/gemini-2.5-pro' }] }, ['gemini-2.5-pro']],
      [{ kind: 'ollama', baseUrl: 'http://o:11434', apiKey: null }, { models: [{ name: 'llama3.1:8b' }] }, ['llama3.1:8b']],
      [{ kind: 'openai', baseUrl: null, apiKey: 'k' }, { data: [{ id: 'gpt-5' }] }, ['gpt-5']],
    ];
    for (const [endpoint, answer, ids] of shapes) {
      const { fetchImpl } = vendor(() => ({ json: answer }));
      expect((await listVendorModels(endpoint, fetchImpl)).map((m) => m.id), endpoint.kind).toEqual(ids);
    }
  });
});

describe('the schema subset', () => {
  it('refuses what it cannot check, rather than half-checking it', () => {
    expect(schemaProblem({ type: 'object', properties: { a: { $ref: '#/defs/a' } } })).toBe('$.a: "$ref" is not supported');
    expect(schemaProblem({ type: 'object', additionalProperties: { type: 'string' } })).toMatch(/only true or false/);
    expect(schemaProblem({ type: 'tuple' })).toMatch(/unknown type/);
    expect(schemaProblem({ type: ['string', 'null'], maxLength: 3 })).toBeNull();
  });

  it('builds instances that pass its own check', () => {
    const schema = {
      type: 'object',
      properties: { a: { type: 'integer', minimum: 5 }, b: { type: ['string', 'null'], minLength: 2 }, c: { type: 'array', items: { enum: ['x', 'y'] }, minItems: 2 } },
      required: ['a', 'b', 'c'],
      additionalProperties: false,
    };
    const value = minimalInstance(schema);
    expect(value).toEqual({ a: 5, b: 'xx', c: ['x', 'x'] });
    expect(validate(schema, value)).toEqual([]);
    expect(validate(schema, { a: 4, b: null, c: ['z'], d: 1 })).toEqual([
      '$.a: below 5',
      '$.c: fewer than 2 items',
      '$.c[0]: must be one of "x", "y"',
      '$.d: is not allowed',
    ]);
  });
});
