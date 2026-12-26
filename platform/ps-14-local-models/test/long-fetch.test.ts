import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ollamaEngine } from '../server/engine.js';
import { longFetch } from '../server/long-fetch.js';

/**
 * Node's fetch ends after 300 s without a header, whatever the caller allows.
 * Waiting that long in a test is no option; that the slow calls do not go
 * through it is what counts.
 */
let server: Server | undefined;
afterEach(async () => {
  vi.unstubAllGlobals();
  server?.closeAllConnections();
  await new Promise((r) => (server ? server.close(() => r(null)) : r(null)));
  server = undefined;
});

async function engine(delayMs: number, status = 200): Promise<{ url: string; asked: { method?: string; url?: string; body: string }[] }> {
  const asked: { method?: string; url?: string; body: string }[] = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      asked.push({ method: req.method, url: req.url, body });
      setTimeout(() => res.writeHead(status, { 'content-type': 'application/json' }).end(status === 204 ? undefined : '{"message":{"content":"Grüße"}}'), delayMs);
    });
  });
  await new Promise((r) => server!.listen(0, '127.0.0.1', () => r(null)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

describe('longFetch', () => {
  it('sends what fetch sends and answers what fetch answers', async () => {
    const { url, asked } = await engine(0, 503);
    const res = await longFetch(`${url}/api/chat?x=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":"ö"}' });
    expect([res.ok, res.status, res.headers.get('content-type')]).toEqual([false, 503, 'application/json']);
    expect(await res.json()).toEqual({ message: { content: 'Grüße' } });
    expect(asked).toEqual([{ method: 'POST', url: '/api/chat?x=1', body: '{"a":"ö"}' }]);
  });

  it('is ended by the caller’s limit only, and says it was the limit', async () => {
    const { url } = await engine(5_000);
    await expect(longFetch(url, { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ name: 'TimeoutError' });
    const gone = new AbortController();
    setTimeout(() => gone.abort(), 20);
    await expect(longFetch(url, { signal: gone.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(longFetch('http://127.0.0.1:1/', {})).rejects.toMatchObject({ message: 'fetch failed', cause: { code: 'ECONNREFUSED' } });
  });

  it('answers without a body are read too', async () => {
    const { url } = await engine(0, 204);
    expect((await longFetch(url)).status).toBe(204);
  });

  it('carries the engine’s slow calls: an answer, and loading a model', async () => {
    const { url, asked } = await engine(0);
    vi.stubGlobal('fetch', () => Promise.reject(new Error('Node’s fetch ends after 300 s')));
    const e = ollamaEngine(url, { timeoutMs: 600_000 });
    expect((await e.chat({ model: 'm' }, new AbortController().signal)).body).toEqual({ message: { content: 'Grüße' } });
    await e.load('m', { keepAliveMinutes: 5, contextTokens: 4096 });
    expect(asked.map((a) => a.url)).toEqual(['/api/chat', '/api/generate']);
  });
});
