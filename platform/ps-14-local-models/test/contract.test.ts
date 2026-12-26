import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { CATALOG } from '../server/catalog.js';
import { serviceCaller } from '../server/callers.js';
import { FakeEngine } from './fake-engine.js';
// Drive the *real* client source against the *real* service over HTTP — the
// one test that catches client↔service drift (see ps-02 contract test).
import { LocalModelsClient } from '../../clients/src/index.js';

const db = openDb(':memory:');
const engine = new FakeEngine();
let server: Server;
let client: LocalModelsClient;

beforeAll(async () => {
  const model = CATALOG.find((e) => e.id === 'gemma4-e4b')!;
  engine.install(model.engine_model, model.digest);
  const auth = { username: 'admin', password: 'p', secret: 's', ttlHours: 1, secureCookie: false, callers: [serviceCaller('ps-04-ai-platform', 'token', ['chat'])] };
  server = createApp({ db, auth, engine, memoryMb: 16_000, defaultModel: 'gemma4-e4b' }).listen(0);
  await new Promise((r) => server.once('listening', r));
  client = new LocalModelsClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, serviceToken: 'token' });
});

afterAll(() => {
  server.close();
  db.close();
});

describe('LocalModelsClient ↔ PS-14 contract', () => {
  it('lists the models with their state on this server', async () => {
    const { models } = await client.models();
    expect(models.find((m) => m.id === 'gemma4-e4b')).toMatchObject({ state: 'ready', default: true, too_big: false, progress: null, problem: null });
    expect(models.find((m) => m.id === 'qwen3.5-9b')).toMatchObject({ state: 'missing', supports_tools: expect.any(Boolean), context_tokens: expect.any(Number) });
  });

  it('says how the engine is doing', async () => {
    expect(await client.status()).toMatchObject({
      engine: { reachable: true, problem: null },
      memory_mb: 16_000,
      default_model: 'gemma4-e4b',
      queue: { running: 0, waiting: { interactive: 0, background: 0 }, parallel: expect.any(Number) },
      speed: [],
    });
  });
});
