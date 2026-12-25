import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { serviceCaller } from '../server/callers.js';
import type { AuthConfig } from '../server/auth.js';
import { CATALOG } from '../server/catalog.js';
import { FakeEngine } from './fake-engine.js';

const GEMMA = CATALOG.find((e) => e.id === 'gemma4-e4b')!;
const QWEN9 = CATALOG.find((e) => e.id === 'qwen3.5-9b')!;

const auth: AuthConfig = {
  username: 'admin',
  password: 'pw',
  secret: 'test-secret',
  ttlHours: 1,
  secureCookie: false,
  callers: [serviceCaller('ps-04-ai-platform', 'ai-token', ['chat']), serviceCaller('someone-else', 'other-token', ['other'])],
};
const ps04 = { 'X-Service-Token': 'ai-token' };

let db: Database.Database;
let engine: FakeEngine;
let app: Express;

function build(over: Partial<Parameters<typeof createApp>[0]> = {}) {
  app = createApp({ db, auth, engine, memoryMb: 16_000, defaultModel: 'gemma4-e4b', ...over });
}

async function adminToken(): Promise<string> {
  return (await request(app).post('/api/login').send({ username: 'admin', password: 'pw' })).body.token as string;
}

const until = async (cond: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 100 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 5));
};

beforeEach(() => {
  db = openDb(':memory:');
  engine = new FakeEngine();
  build();
});

describe('who may do what', () => {
  it('lets PS-04 read and ask, and nobody else', async () => {
    expect((await request(app).get('/api/models')).status).toBe(401);
    expect((await request(app).get('/api/models').set({ 'X-Service-Token': 'other-token' })).status).toBe(403);
    expect((await request(app).get('/api/models').set(ps04)).status).toBe(200);
    expect((await request(app).post('/api/chat').send({})).status).toBe(401);
  });

  it('leaves installing and removing to the admin', async () => {
    expect((await request(app).post('/api/models/gemma4-e4b/install').set(ps04)).status).toBe(401);
    expect((await request(app).delete('/api/models/gemma4-e4b').set(ps04)).status).toBe(401);
    const token = await adminToken();
    expect((await request(app).post('/api/models/gemma4-e4b/install').set('Authorization', `Bearer ${token}`)).status).toBe(202);
  });
});

describe('the catalogue on this server', () => {
  it('reads each state from the engine: missing, ready, or the wrong weights', async () => {
    engine.install(GEMMA.engine_model, GEMMA.digest);
    engine.install('qwen3.5:4b', 'sha256:' + 'a'.repeat(64));
    const { body } = await request(app).get('/api/models').set(ps04);
    const state = Object.fromEntries(body.models.map((m: { id: string; state: string }) => [m.id, m.state]));
    expect(state).toEqual({ 'gemma4-e4b': 'ready', 'qwen3.5-4b': 'wrong_digest', 'qwen3.5-9b': 'missing' });
    expect(body.models[0].default).toBe(true);
  });

  it('marks a model too big for the engine, and refuses to install it', async () => {
    build({ memoryMb: 6000 });
    const { body } = await request(app).get('/api/models').set(ps04);
    expect(body.models.find((m: { id: string }) => m.id === 'gemma4-e4b').too_big).toBe(true);
    expect(body.models.find((m: { id: string }) => m.id === 'qwen3.5-4b').too_big).toBe(false);
    const res = await request(app).post('/api/models/gemma4-e4b/install').set('Authorization', `Bearer ${await adminToken()}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/7500 MB.*6000 MB/);
  });

  it('keeps a download only when it is the pinned version', async () => {
    const token = await adminToken();
    engine.pullDigest.set(GEMMA.engine_model, GEMMA.digest);
    engine.pullDigest.set(QWEN9.engine_model, 'sha256:' + 'b'.repeat(64)); // pushed again upstream
    await request(app).post('/api/models/gemma4-e4b/install').set('Authorization', `Bearer ${token}`);
    await request(app).post('/api/models/qwen3.5-9b/install').set('Authorization', `Bearer ${token}`);
    await until(async () => (await request(app).get('/api/models').set(ps04)).body.models.every((m: { state: string }) => m.state !== 'downloading'));
    const { body } = await request(app).get('/api/models').set(ps04);
    const byId = Object.fromEntries(body.models.map((m: { id: string }) => [m.id, m]));
    expect(byId['gemma4-e4b'].state).toBe('ready');
    expect(byId['qwen3.5-9b'].state).toBe('failed');
    expect(byId['qwen3.5-9b'].problem).toMatch(/not the pinned version/);
    expect(engine.removed).toContain(QWEN9.engine_model);
  });

  it('records who installed and removed what, and the record cannot be changed', async () => {
    const token = await adminToken();
    engine.pullDigest.set(GEMMA.engine_model, GEMMA.digest);
    await request(app).post('/api/models/gemma4-e4b/install').set('Authorization', `Bearer ${token}`);
    await until(() => engine.installedModels.length === 1);
    await until(async () => (await request(app).get('/api/model-events').set('Authorization', `Bearer ${token}`)).body.total === 2);
    await request(app).delete('/api/models/gemma4-e4b').set('Authorization', `Bearer ${token}`);
    const { body } = await request(app).get('/api/model-events').set('Authorization', `Bearer ${token}`);
    expect(body.events.map((e: { action: string }) => e.action)).toEqual(['removed', 'install.done', 'install.started']);
    expect(body.events.every((e: { actor: string }) => e.actor === 'admin')).toBe(true);
    expect(() => db.prepare('DELETE FROM model_events').run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE model_events SET actor = 'x'").run()).toThrow(/append-only/);
  });

  it('says the engine is down instead of claiming nothing is installed', async () => {
    engine.down = true;
    expect((await request(app).get('/api/models').set(ps04)).status).toBe(503);
    const status = (await request(app).get('/api/status').set(ps04)).body;
    expect(status.engine).toMatchObject({ reachable: false });
    expect(status.engine.problem).toMatch(/cannot be reached/);
  });
});

describe('an answer', () => {
  beforeEach(() => engine.install(GEMMA.engine_model, GEMMA.digest));

  const ask = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    request(app).post('/api/chat').set({ ...ps04, ...headers }).send({ model: 'gemma4-e4b', messages: [{ role: 'user', content: 'Hallo?' }], ...body });

  it('comes back in the engine’s own shape, with the catalogue’s settings, not the caller’s', async () => {
    const res = await ask({ options: { num_predict: 200, temperature: 0, num_ctx: 128000 }, think: true });
    expect(res.status).toBe(200);
    expect(res.body.message.content).toBe('Hallo');
    const sent = engine.chats[0]!;
    expect(sent.model).toBe('gemma4:e4b');
    expect(sent.think).toBe(false);
    expect(sent.stream).toBe(false);
    expect(sent.options).toEqual({ num_ctx: GEMMA.context_tokens, num_predict: 200, temperature: 0 });
    expect(res.headers['x-queue-wait-ms']).toBeDefined();
  });

  it('refuses a tool without a name, and says which', async () => {
    for (const tools of [[null, null], ['a', 'b'], [{}, { function: {} }]]) {
      const res = await ask({ tools });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('tools[0]');
    }
  });

  it('sends tools in one order with sorted keys, however the caller built them', async () => {
    const tool = (name: string) => ({ type: 'function', function: { parameters: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } } }, name, description: `${name} tool` } });
    await ask({ tools: [tool('zeta'), tool('alpha')] });
    await ask({ tools: [tool('alpha'), tool('zeta')].map((t) => ({ function: t.function, type: t.type })) });
    const [one, two] = engine.chats.map((c) => JSON.stringify(c.tools));
    expect(one).toBe(two);
    expect(one!.indexOf('alpha')).toBeLessThan(one!.indexOf('zeta'));
    expect(one).toContain('"description":"alpha tool","name":"alpha","parameters":{"properties":{"a"');
  });

  it('forces the shape of a structured answer through the engine', async () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
    await ask({ format: schema });
    expect(engine.chats[0]!.format).toEqual(schema);
  });

  it('refuses a conversation too long for the model instead of letting the engine cut its start off', async () => {
    const res = await ask({ messages: [{ role: 'system', content: 'x'.repeat(40_000) }, { role: 'user', content: 'Und?' }] });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/tokens/);
    expect(engine.chats).toHaveLength(0);
  });

  it('refuses a model outside the catalogue, one not installed, and one too big', async () => {
    expect((await ask({ model: 'llama3:8b' })).status).toBe(404);
    expect((await ask({ model: 'qwen3.5-9b' })).body.error).toMatch(/not installed/);
    build({ memoryMb: 6000 });
    const res = await ask({});
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/memory/);
    expect(engine.chats).toHaveLength(0);
  });

  it('says why the engine failed: its error as a 502, unreachable as a 503', async () => {
    engine.answer = () => ({ status: 500, body: { error: 'model runner crashed' } });
    const failed = await ask({});
    expect(failed.status).toBe(502);
    expect(failed.body.error).toMatch(/model runner crashed/);
    engine.down = true;
    const down = await ask({});
    expect(down.status).toBe(503);
    expect(down.body.error).toMatch(/cannot be reached/);
  });

  it('keeps who asked, how long it took and how many tokens — never what was said', async () => {
    await ask({ messages: [{ role: 'user', content: 'Kundin Erika Mustermann, IBAN DE02…' }] }, { 'X-On-Behalf-Of': 'mod-12-support-tickets', 'X-Priority': 'background' });
    const rows = db.prepare('SELECT * FROM calls').all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ caller: 'ps-04-ai-platform', on_behalf_of: 'mod-12-support-tickets', model: 'gemma4-e4b', priority: 'background', prompt_tokens: 12, completion_tokens: 3, outcome: 'ok' });
    const everything = JSON.stringify(db.prepare('SELECT * FROM calls').all()) + JSON.stringify(db.prepare('SELECT * FROM model_events').all());
    expect(everything).not.toMatch(/Mustermann|IBAN|Hallo/);
  });

  it('unloads what is loaded when the next model would not fit beside it — and only then', async () => {
    engine.install('qwen3.5:4b', CATALOG.find((e) => e.id === 'qwen3.5-4b')!.digest);
    build({ memoryMb: 12_000 }); // Gemma (7.5 GB) and Qwen 4B (4.3 GB) fit together
    await ask({});
    await ask({ model: 'qwen3.5-4b' });
    expect(engine.unloaded).toEqual([]);
    build({ memoryMb: 9_000 }); // they do not
    await ask({});
    expect(engine.unloaded).toEqual(['qwen3.5:4b']);
    expect(engine.loadedModels.map((m) => m.name)).toEqual(['gemma4:e4b']);
  });

  it('unloads a model the catalogue does not know before loading one of its own', async () => {
    engine.loadedModels = [{ name: 'somebody-elses:70b' }];
    await ask({});
    expect(engine.unloaded).toEqual(['somebody-elses:70b']);
  });

  it('derives the speed from the log', async () => {
    await ask({});
    await ask({});
    const { body } = await request(app).get('/api/status').set(ps04);
    expect(body.speed).toEqual([{ model: 'gemma4-e4b', tokens_per_second: 10, calls: 2 }]);
  });

  it('lets a person go before a waiting nightly run', async () => {
    let open!: () => void;
    engine.gate = new Promise<void>((r) => (open = r));
    const night1 = ask({ messages: [{ role: 'user', content: 'night-1' }] }, { 'X-Priority': 'background' }).then((r) => r);
    await until(() => engine.chats.length === 1);
    const night2 = ask({ messages: [{ role: 'user', content: 'night-2' }] }, { 'X-Priority': 'background' }).then((r) => r);
    const person = ask({ messages: [{ role: 'user', content: 'person' }] }).then((r) => r);
    await until(async () => (await request(app).get('/api/status').set(ps04)).body.queue.waiting.background === 1);
    open();
    await Promise.all([night1, night2, person]);
    expect(engine.chats.map((c) => (c.messages as { content: string }[])[0]!.content)).toEqual(['night-1', 'person', 'night-2']);
  });

  it('refuses one module that floods the queue, with a 429 that says so', async () => {
    build({ maxWaitingPerCaller: 1 });
    let open!: () => void;
    engine.gate = new Promise<void>((r) => (open = r));
    const as = { 'X-On-Behalf-Of': 'mod-18-ai-agents' };
    const first = ask({}, as).then((r) => r);
    await until(() => engine.chats.length === 1);
    const second = ask({}, as).then((r) => r);
    await until(async () => (await request(app).get('/api/status').set(ps04)).body.queue.waiting.interactive === 1);
    const third = await ask({}, as);
    expect(third.status).toBe(429);
    expect(third.body.error).toMatch(/mod-18-ai-agents/);
    expect((await Promise.race([ask({}, { 'X-On-Behalf-Of': 'mod-12-support-tickets' }).then(() => 'answered'), new Promise((r) => setTimeout(() => r('queued'), 50))]))).toBe('queued');
    open();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
  });

  it('validates what it is sent', async () => {
    const res = await ask({ messages: [{ role: 'robot', content: 1 }], options: { num_predict: 0 }, priority: 'urgent' });
    expect(res.status).toBe(422);
    expect(res.body.details.map((d: { field: string }) => d.field)).toEqual(expect.arrayContaining(['messages[0]', 'options.num_predict', 'priority']));
  });
});

describe('usage', () => {
  it('sums calls and compute time per module and model for the admin', async () => {
    engine.install(GEMMA.engine_model, GEMMA.digest);
    for (const mod of ['mod-12-support-tickets', 'mod-12-support-tickets', 'mod-18-ai-agents']) {
      await request(app).post('/api/chat').set({ ...ps04, 'X-On-Behalf-Of': mod }).send({ model: 'gemma4-e4b', messages: [{ role: 'user', content: 'x' }] });
    }
    expect((await request(app).get('/api/usage').set(ps04)).status).toBe(401);
    const { body } = await request(app).get('/api/usage').set('Authorization', `Bearer ${await adminToken()}`);
    expect(body.usage.map((u: { caller: string; calls: number }) => [u.caller, u.calls])).toEqual([
      ['mod-12-support-tickets', 2],
      ['mod-18-ai-agents', 1],
    ]);
  });
});
