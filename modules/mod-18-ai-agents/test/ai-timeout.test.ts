import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { configFromEnv } from '../server/config.js';
import { ps04Gateway } from '../server/ai.js';

/**
 * AI_TIMEOUT_SECONDS: how long a run waits for one model call through PS-04.
 * It was fixed at 180 s, so with a local model whose report takes longer the
 * run failed here whatever PS-04 allowed.
 */

let ps04: Server | undefined;
afterEach(async () => {
  ps04?.closeAllConnections();
  await new Promise((r) => (ps04 ? ps04.close(() => r(null)) : r(null)));
  ps04 = undefined;
});

/** A PS-04 whose model takes `delayMs` to answer a completion. */
async function slowPs04(delayMs: number): Promise<string> {
  ps04 = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const timer = setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1, model_id: 1, provider: 'ollama', model: 'qwen2.5:7b', text: 'Bericht', tool_calls: [], stop_reason: 'end', usage: { prompt_tokens: 1, completion_tokens: 1 }, cost_microcents: 0 }));
      }, delayMs);
      res.on('close', () => clearTimeout(timer));
    });
  });
  await new Promise((r) => ps04!.listen(0, '127.0.0.1', () => r(null)));
  return `http://127.0.0.1:${(ps04!.address() as AddressInfo).port}`;
}

const input = { model_id: 1, messages: [{ role: 'user' as const, content: 'Was steht an?' }] };

describe('AI_TIMEOUT_SECONDS', () => {
  it('defaults to 180 seconds, as before it was configurable', () => {
    expect(configFromEnv({}).aiTimeoutSeconds).toBe(180);
  });

  it('reads a longer limit for a local model', () => {
    expect(configFromEnv({ AI_TIMEOUT_SECONDS: '900' }).aiTimeoutSeconds).toBe(900);
  });

  it.each(['0', '9', '7201', 'lang', '1.5'])('refuses %o at start-up', (raw) => {
    expect(() => configFromEnv({ AI_TIMEOUT_SECONDS: raw })).toThrow(/AI_TIMEOUT_SECONDS/);
  });

  it('is the limit the gateway waits for a model, not a fixed one', async () => {
    const base = await slowPs04(1_500);
    // Waits long enough: the answer arrives.
    await expect(ps04Gateway(base, 'token', 5).chat(input)).resolves.toMatchObject({ text: 'Bericht' });
    // Too short: the call gives up instead of hanging on.
    await expect(ps04Gateway(base, 'token', 1).chat(input)).rejects.toThrow();
  });
});
