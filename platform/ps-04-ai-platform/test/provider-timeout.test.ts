import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import type { AuthConfig } from '../server/auth.js';
import { serviceCaller } from '../server/callers.js';
import { configFromEnv } from '../server/config.js';
import { hardeningFromEnv } from '../server/hardening.js';

/**
 * How long PS-04 waits for a model (PROVIDER_TIMEOUT_SECONDS), and that the
 * wait is not cut short by REQUEST_TIMEOUT_MS.
 *
 * Found by running MOD-18 against Qwen 2.5 7B on Ollama on four CPU cores:
 * the report turn took about 90 s. PS-04's socket limit (30 s, hardening.ts)
 * closed the caller's connection while the model was still writing — MOD-18
 * saw "fetch failed" — and once that was raised, the fixed 120 s per vendor
 * call was the next wall. Over real sockets, because a socket timeout is
 * exactly what supertest's in-process requests would not exercise.
 */

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('mod-18-ai-agents', 'agents-token', ['chat'])],
};

let vendor: Server;
let vendorDelayMs = 0;
let ps04: Server;
let base = '';

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
}

/** An Ollama that thinks for vendorDelayMs, then answers like /api/chat does. */
function slowOllama(): Server {
  return createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const timer = setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: { role: 'assistant', content: '### Rechnungen\n- 4 überfällig' }, done_reason: 'stop', prompt_eval_count: 12, eval_count: 7 }));
      }, vendorDelayMs);
      res.on('close', () => clearTimeout(timer));
    });
  });
}

async function boot(providerTimeoutMs: number): Promise<number> {
  const ollama = await listen(vendor);
  const app = createApp({
    db: openDb(':memory:'),
    auth,
    ollamaBaseUrl: ollama,
    providerTimeoutMs,
    // The short socket limit under test; the default is 30 s.
    hardening: hardeningFromEnv({ REQUEST_TIMEOUT_MS: '200', RATE_LIMIT_RPM: '0', LOGIN_RATE_LIMIT_RPM: '0' }),
  });
  ps04 = createServer(app);
  base = await listen(ps04);
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'test-pass' }) });
  const admin = { authorization: `Bearer ${((await login.json()) as { token: string }).token}`, 'content-type': 'application/json' };
  const conns = (await (await fetch(`${base}/api/connections`, { headers: admin })).json()) as { connections: { id: number; kind: string }[] };
  const ollamaConn = conns.connections.find((c) => c.kind === 'ollama')!;
  const model = await fetch(`${base}/api/models`, {
    method: 'POST',
    headers: admin,
    body: JSON.stringify({ connection_id: ollamaConn.id, model: 'qwen2.5:7b', label: 'Qwen lokal', supports_tools: true, personal_data: true }),
  });
  expect(model.status).toBe(201);
  return ((await model.json()) as { model: { id: number } }).model.id;
}

function complete(modelId: number) {
  return fetch(`${base}/api/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Service-Token': 'agents-token' },
    body: JSON.stringify({ model_id: modelId, messages: [{ role: 'user', content: 'Was steht an?' }] }),
  });
}

beforeEach(() => {
  vendor = slowOllama();
});
afterEach(async () => {
  await new Promise((r) => ps04?.close(() => r(null)));
  ps04?.closeAllConnections();
  vendor.closeAllConnections();
  await new Promise((r) => vendor.close(() => r(null)));
});

describe('a model slower than REQUEST_TIMEOUT_MS', () => {
  it('still answers: a route that waits on a model outlasts the idle-socket limit', async () => {
    vendorDelayMs = 900; // more than four times the 200 ms socket limit
    const modelId = await boot(5_000);
    const res = await complete(modelId);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { text: string }).text).toContain('Rechnungen');
  });

  it('is cut at PROVIDER_TIMEOUT_SECONDS with a 502 that says why, not a dropped socket', async () => {
    vendorDelayMs = 3_000;
    const modelId = await boot(400);
    const res = await complete(modelId);
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).toMatch(/timeout|abort/i);
  });

  it('keeps the short limit for a client that never finishes its request', async () => {
    await boot(5_000);
    const { port } = new URL(base);
    const closedAfter = await new Promise<number>((resolve) => {
      const start = Date.now();
      const socket = connect(Number(port), '127.0.0.1', () => {
        // Headers, then silence: the body never comes, so no route runs.
        socket.write('POST /api/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
      });
      socket.on('close', () => resolve(Date.now() - start));
      socket.on('error', () => undefined);
    });
    expect(closedAfter).toBeLessThan(2_000);
  });
});

describe('PROVIDER_TIMEOUT_SECONDS', () => {
  it('defaults to 120 seconds', () => {
    expect(configFromEnv({}).providerTimeoutMs).toBe(120_000);
    expect(configFromEnv({ PROVIDER_TIMEOUT_SECONDS: '' }).providerTimeoutMs).toBe(120_000);
  });

  it('reads a longer limit for a local model', () => {
    expect(configFromEnv({ PROVIDER_TIMEOUT_SECONDS: '600' }).providerTimeoutMs).toBe(600_000);
  });

  it.each(['0', '4', '3601', '2m', '1.5', '-60'])('refuses %o at start-up rather than guessing', (raw) => {
    expect(() => configFromEnv({ PROVIDER_TIMEOUT_SECONDS: raw })).toThrow(/PROVIDER_TIMEOUT_SECONDS/);
  });
});
