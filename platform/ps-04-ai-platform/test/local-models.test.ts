import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createApp, type AppOptions } from '../server/app.js';
import { openDb } from '../server/db.js';
import type { AuthConfig } from '../server/auth.js';
import type { FetchLike } from '../server/providers/index.js';
import { serviceCaller } from '../server/callers.js';
import { syncLocalModels, type ModelsContext } from '../server/models.js';

/**
 * PS-14's models as a connection, and calls by class (`tier`) with their one
 * kind of fallback. Offline: PS-14 and the cloud vendor are doubles that
 * record what they were sent.
 */

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('mod-12-support-tickets', 'support-token', ['chat']), serviceCaller('mod-04-invoice-billing', 'billing-token', ['extract'])],
};
const support = { 'X-Service-Token': 'support-token' };
const key = Buffer.from('11'.repeat(32), 'hex');
const PS14 = 'http://ps14:4014';

const catalogue = {
  models: [
    { id: 'gemma4-e4b', label: 'Gemma 4 E4B', tier: 'small', state: 'ready', too_big: false, supports_tools: true, context_tokens: 12288 },
    { id: 'qwen3.5-4b', label: 'Qwen 3.5 4B', tier: 'small', state: 'missing', too_big: false, supports_tools: true, context_tokens: 12288 },
    { id: 'qwen3.5-9b', label: 'Qwen 3.5 9B', tier: 'medium', state: 'ready', too_big: false, supports_tools: true, context_tokens: 12288 },
    { id: 'big-one', label: 'Too big', tier: 'medium', state: 'ready', too_big: true, supports_tools: true, context_tokens: 12288 },
  ],
};

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

/** PS-14 and a cloud vendor on one fetch: `local` and `cloud` say how each answers. */
function network() {
  const sent: Sent[] = [];
  const state = {
    local: (): { status: number; json: unknown } => ({ status: 200, json: { message: { role: 'assistant', content: 'lokal' }, done_reason: 'stop', prompt_eval_count: 30, eval_count: 5 } }),
    cloud: (): { status: number; json: unknown } => ({
      status: 200,
      json: { choices: [{ message: { content: 'cloud' }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 5 } },
    }),
  };
  const fetchImpl: FetchLike = async (url, init) => {
    const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    sent.push({ url, headers: init.headers, body });
    const a = url === `${PS14}/api/models` ? { status: 200, json: catalogue } : url.startsWith(PS14) ? state.local() : state.cloud();
    return { ok: a.status < 300, status: a.status, json: async () => a.json };
  };
  return { sent, state, fetchImpl };
}

let db: Database.Database;
let net: ReturnType<typeof network>;
let ctx: ModelsContext;
let app: Express;

function makeApp(extra: Partial<AppOptions> = {}): Express {
  return createApp({ db, auth, encryptionKey: key, fetchImpl: net.fetchImpl, localModelsUrl: PS14, localModelsToken: 'ps04-token', onModels: (m) => (ctx = m), ...extra });
}
async function admin(): Promise<{ Authorization: string }> {
  const token = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body.token as string;
  return { Authorization: `Bearer ${token}` };
}
/** A cloud model the admin approved, in a class. */
async function cloudModel(extra: Record<string, unknown>) {
  const a = await admin();
  const conn = await request(app).post('/api/connections').set(a).send({ kind: 'openai-compatible', name: `Cloud ${Math.random()}`, base_url: 'https://cloud.example/v1', api_key: 'sk-test' });
  const model = await request(app)
    .post('/api/models')
    .set(a)
    .send({ connection_id: conn.body.connection.id, model: 'cloud-model', label: 'Cloud', supports_tools: true, input_cents_per_mtok: 100, output_cents_per_mtok: 400, ...extra });
  expect(model.status).toBe(201);
  return model.body.model as { id: number };
}
const localIds = () =>
  Object.fromEntries((db.prepare('SELECT id, model FROM approved_models WHERE created_by = ?').all('ps-14-local-models') as { id: number; model: string }[]).map((r) => [r.model, r.id]));

beforeEach(() => {
  db = openDb(':memory:');
  net = network();
  app = makeApp();
});

describe('PS-14 as a connection', () => {
  it('comes from LOCAL_MODELS_URL, and cannot be made by hand', async () => {
    const a = await admin();
    const { body } = await request(app).get('/api/connections').set(a);
    expect(body.connections).toEqual([expect.objectContaining({ kind: 'local', name: 'Local models (PS-14)', source: 'env', available: true })]);
    const made = await request(app).post('/api/connections').set(a).send({ kind: 'local', name: 'Mine', base_url: 'http://elsewhere:4014' });
    expect(made.status).toBe(422);
    expect(made.body.details[0].message).toMatch(/LOCAL_MODELS_URL/);
  });

  it('approves the installed models that fit — free, for personal data, first in their class — once', async () => {
    expect(await syncLocalModels(ctx)).toBe(2);
    const { body } = await request(app).get('/api/models').set(support);
    const local = body.models.filter((m: { kind: string }) => m.kind === 'local');
    expect(local.map((m: { model: string; tier: string; tier_rank: number }) => [m.model, m.tier, m.tier_rank])).toEqual([
      ['gemma4-e4b', 'small', 10],
      ['qwen3.5-9b', 'medium', 11],
    ]);
    expect(local.every((m: { personal_data: boolean; input_cents_per_mtok: number; output_cents_per_mtok: number }) => m.personal_data && m.input_cents_per_mtok === 0 && m.output_cents_per_mtok === 0)).toBe(true);
    expect(net.sent.find((s) => s.url === `${PS14}/api/models`)!.headers['x-service-token']).toBe('ps04-token');

    // Withdrawn by the admin stays withdrawn: the next round approves nothing again.
    await request(app).patch(`/api/models/${localIds()['gemma4-e4b']}`).set(await admin()).send({ withdrawn: true });
    expect(await syncLocalModels(ctx)).toBe(0);
    const changes = (await request(app).get('/api/model-changes').set(await admin())).body.changes;
    expect(changes.filter((c: { actor: string }) => c.actor === 'ps-14-local-models')).toHaveLength(2);
  });

  it('asks PS-14 with its own token, says who waits, and for which module', async () => {
    await syncLocalModels(ctx);
    const res = await request(app).post('/api/chat/completions').set(support).send({ model_id: localIds()['gemma4-e4b'], priority: 'background', messages: [{ role: 'user', content: 'Kategorie?' }] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ text: 'lokal', provider: 'local', cost_microcents: 0 });
    const call = net.sent.find((s) => s.url === `${PS14}/api/chat`)!;
    expect(call.headers).toMatchObject({ 'x-service-token': 'ps04-token', 'x-priority': 'background', 'x-on-behalf-of': 'mod-12-support-tickets' });
    expect(call.headers.authorization).toBeUndefined();
    expect(call.body!.model).toBe('gemma4-e4b');
  });
});

describe('the think switch for an Ollama of the customer’s own', () => {
  it('is sent only when the admin set it', async () => {
    const a = await admin();
    const conn = await request(app).post('/api/connections').set(a).send({ kind: 'ollama', name: 'Firmen-Ollama', base_url: 'http://ollama.firma:11434' });
    const approve = (model: string, think?: boolean | null) =>
      request(app).post('/api/models').set(a).send({ connection_id: conn.body.connection.id, model, label: model, ...(think === undefined ? {} : { think }) });
    const qwen = (await approve('qwen3.5:9b', false)).body.model;
    const other = (await approve('mistral')).body.model;
    expect(qwen.think).toBe(false);
    expect(other.think).toBeNull();
    for (const m of [qwen, other]) await request(app).post('/api/chat/completions').set(support).send({ model_id: m.id, messages: [{ role: 'user', content: 'x' }] });
    const bodies = net.sent.filter((s) => s.url === 'http://ollama.firma:11434/api/chat').map((s) => s.body!);
    expect(bodies[0]!.think).toBe(false);
    expect('think' in bodies[1]!).toBe(false);
  });
});

describe('a call by class', () => {
  const ask = (body: Record<string, unknown> = {}) =>
    request(app).post('/api/chat/completions').set(support).send({ tier: 'small', messages: [{ role: 'user', content: 'Kategorie?' }], ...body });

  beforeEach(async () => {
    await syncLocalModels(ctx);
  });

  it('starts with the free local model, and says how it chose', async () => {
    await cloudModel({ tier: 'small' });
    const res = await ask();
    expect(res.status).toBe(200);
    expect(res.body.provider).toBe('local');
    expect(res.body.routing).toEqual({ tier: 'small', fallback_used: false, skipped: [] });
    const logged = db.prepare('SELECT routing FROM completions ORDER BY id DESC LIMIT 1').get() as { routing: string };
    expect(JSON.parse(logged.routing)).toEqual(res.body.routing);
  });

  it('goes on to the next model of the class when one cannot be reached — and says so', async () => {
    await cloudModel({ tier: 'small' });
    net.state.local = () => ({ status: 503, json: { error: 'The engine at http://engine:11434 cannot be reached' } });
    const res = await ask();
    expect(res.status).toBe(200);
    expect(res.body.provider).toBe('openai-compatible');
    expect(res.body.routing.fallback_used).toBe(true);
    expect(res.body.routing.skipped).toEqual([expect.objectContaining({ label: 'Gemma 4 E4B (local)', reason: expect.stringMatching(/503/) })]);
  });

  it('counts a local model still downloading as unavailable, and a queue that is full', async () => {
    await cloudModel({ tier: 'small' });
    for (const answer of [{ status: 409, json: { error: 'Gemma 4 E4B is still downloading (40 %)' } }, { status: 429, json: { error: 'queue full' } }]) {
      net.state.local = () => answer;
      expect((await ask()).body.provider).toBe('openai-compatible');
    }
  });

  it('does not fall back from a request the model refused, or from an answer outside the schema', async () => {
    await cloudModel({ tier: 'small' });
    net.state.local = () => ({ status: 400, json: { error: 'bad tool definition' } });
    const refused = await ask();
    expect(refused.status).toBe(502);
    expect(refused.body.error).toMatch(/bad tool definition/);

    net.state.local = () => ({ status: 200, json: { message: { content: '{"kategorie": 7}' }, done_reason: 'stop' } });
    const badShape = await ask({ response_schema: { type: 'object', properties: { kategorie: { type: 'string' } }, required: ['kategorie'] } });
    expect(badShape.status).toBe(502);
    expect(badShape.body.error).toMatch(/response_schema/);
    expect(net.sent.filter((s) => s.url.startsWith('https://cloud.example'))).toHaveLength(0);
  });

  it('passes over a model that cannot take the call, before sending anything', async () => {
    const cloud = await cloudModel({ tier: 'small', personal_data: false });
    await request(app).patch(`/api/models/${localIds()['gemma4-e4b']}`).set(await admin()).send({ supports_tools: false });
    const res = await ask({ personal_data: true, tools: [{ name: 'find', description: 'Find', input_schema: { type: 'object', properties: {} } }] });
    expect(res.status).toBe(409);
    expect(res.body.details.map((d: { message: string }) => d.message)).toEqual(['Gemma 4 E4B (local): takes no tools', 'Cloud: not approved for personal data']);
    expect(net.sent.filter((s) => !s.url.endsWith('/api/models'))).toHaveLength(0);
    void cloud;
  });

  it('never goes to another class, and says when a class has nothing', async () => {
    net.state.local = () => ({ status: 503, json: {} });
    const res = await ask({ tier: 'medium' });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/class "medium" could be reached/);
    const none = await ask({ tier: 'large' });
    expect(none.status).toBe(409);
    expect(none.body.error).toMatch(/No model is set up for the class "large"/);
  });

  it('follows the admin’s order: cloud first when they put it first', async () => {
    await cloudModel({ tier: 'small', tier_rank: 1 });
    expect((await ask()).body.provider).toBe('openai-compatible');
  });

  it('refuses model_id and tier together, and an unknown class', async () => {
    expect((await ask({ model_id: 1 })).status).toBe(422);
    expect((await ask({ tier: 'huge' })).status).toBe(422);
  });

  it('lists each class in the order it is tried, for a module to show what is set up', async () => {
    await cloudModel({ tier: 'large' });
    const { body } = await request(app).get('/api/tiers').set(support);
    expect(body.tiers.map((t: { tier: string; models: { label: string }[] }) => [t.tier, t.models.map((m) => m.label)])).toEqual([
      ['small', ['Gemma 4 E4B (local)']],
      ['medium', ['Qwen 3.5 9B (local)']],
      ['large', ['Cloud']],
    ]);
  });
});

describe('reading into fields by class', () => {
  // PS-15 Document Reading holds `extract`; it, not PS-04, knows what an invoice is.
  const reader = { 'X-Service-Token': 'billing-token' };
  const TEXT = 'Stadtwerke Wien Energie GmbH\nRECHNUNG Nr. SW-2026-004512\nRechnungsdatum: 14.10.2026\nGesamtbetrag: 384,24 EUR\nAT61 1904 3002 3457 3201';
  const schema = {
    type: 'object',
    properties: { invoice_number: { type: ['string', 'null'] }, gross: { type: ['string', 'null'] }, iban: { type: ['string', 'null'] } },
    required: ['invoice_number', 'gross', 'iban'],
  };
  const fields = { invoice_number: 'SW-2026-004512', gross: '384.24', iban: 'AT611904300234573201' };
  const instructions = 'Read the invoice number, the gross amount and the IBAN.';

  beforeEach(async () => {
    await syncLocalModels(ctx);
    net.state.local = () => ({ status: 200, json: { message: { role: 'assistant', content: JSON.stringify(fields) }, done_reason: 'stop', prompt_eval_count: 300, eval_count: 80 } });
  });

  it('has the local model read the text with the answer shape forced, for personal data, and keeps the text out of the log', async () => {
    const res = await request(app).post('/api/extract').set(reader).send({ instructions, schema, text: TEXT, tier: 'small' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ data: fields, provider: 'local', model: 'gemma4-e4b', routing: { tier: 'small', fallback_used: false } });
    const toEngine = net.sent.filter((x) => x.url === `${PS14}/api/chat`).pop()!;
    expect(toEngine.body!.format).toEqual(schema);
    expect(toEngine.headers['x-on-behalf-of']).toBe('mod-04-invoice-billing');
    // Tokens, cost and routing for the budget and the admin — never the document.
    const logged = db.prepare('SELECT request, response, routing FROM completions ORDER BY id DESC LIMIT 1').get() as { request: string; response: string; routing: string };
    expect(logged.request).not.toContain('Stadtwerke');
    expect(logged.response).toBe('');
    expect(JSON.parse(logged.routing).tier).toBe('small');
  });

  it('passes over a class model not approved for personal data, unless the caller says there is none', async () => {
    await cloudModel({ tier: 'medium', personal_data: false });
    const a = await admin();
    const local = localIds()['qwen3.5-9b']!;
    await request(app).patch(`/api/models/${local}`).set(a).send({ withdrawn: true });
    const res = await request(app).post('/api/extract').set(reader).send({ instructions, schema, text: TEXT, tier: 'medium' });
    expect(res.status).toBe(409);
    expect(res.body.details[0].message).toMatch(/personal data/);
    net.state.cloud = () => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify(fields) }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 5 } } });
    const plain = await request(app).post('/api/extract').set(reader).send({ instructions, schema, text: 'Lieferschein 7', tier: 'medium', personal_data: false });
    expect(plain.status).toBe(200);
    expect(plain.body.provider).toBe('openai-compatible');
  });

  it('refuses what it cannot read honestly: no route, two routes, no schema, a picture for a class, an unconfigured vendor', async () => {
    const send = (extra: Record<string, unknown>) => request(app).post('/api/extract').set(reader).send({ instructions, schema, text: TEXT, ...extra });
    const fieldsOf = async (extra: Record<string, unknown>) => ((await send(extra)).body.details ?? []).map((d: { field: string }) => d.field);
    expect(await fieldsOf({})).toEqual(['tier']);
    expect(await fieldsOf({ tier: 'small', provider: 'anthropic' })).toEqual(['tier']);
    expect(await fieldsOf({ tier: 'tiny' })).toEqual(['tier']);
    expect(await fieldsOf({ tier: 'small', schema: undefined })).toEqual(['schema']);
    expect(await fieldsOf({ tier: 'small', provider: undefined, instructions: '' })).toEqual(['instructions']);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
    const scan = await send({ text: undefined, content_base64: png, content_type: 'image/png', tier: 'small' });
    expect(scan.status).toBe(422);
    expect(scan.body.error).toMatch(/vision model/);
    const vendor = await send({ provider: 'anthropic' });
    expect(vendor.status).toBe(422);
    expect(vendor.body.error).toMatch(/not configured/);
    // A module granted chat only does not get to read documents through here.
    expect((await request(app).post('/api/extract').set(support).send({ instructions, schema, text: TEXT, tier: 'small' })).status).toBe(403);
  });
});

describe('usage', () => {
  it('sums calls, tokens and cost per module and model for the admin, by month', async () => {
    await syncLocalModels(ctx);
    for (let i = 0; i < 2; i++) await request(app).post('/api/chat/completions').set(support).send({ tier: 'small', actor: 'erika@firma.de', messages: [{ role: 'user', content: 'x' }] });
    expect((await request(app).get('/api/usage').set(support)).status).toBe(401);
    const a = await admin();
    expect((await request(app).get('/api/usage?month=2026-13').set(a)).status).toBe(422);
    const { body } = await request(app).get('/api/usage').set(a);
    expect(body.usage).toEqual([
      expect.objectContaining({ caller: 'module:mod-12-support-tickets', label: 'Gemma 4 E4B (local)', calls: 2, prompt_tokens: 60, completion_tokens: 10, cost_microcents: 0, fallbacks: 0 }),
    ]);
  });
});
