import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkEgressTarget, egressFetch, type EgressPolicy, type ResolveHost } from '../server/egress.js';
import { providerFetch } from '../server/providers/index.js';

/**
 * DNS rebinding: a name that answers with a public address for the egress
 * check and a private one a moment later for the connect. The built-in fetch
 * resolved on its own, so the check approved one address and the socket went
 * to another. The connection is now pinned: the addresses it uses are the
 * ones the policy judged.
 */

let hits = 0;
let server: Server;
let port = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    hits++;
    req.resume();
    res.end('internal');
  });
  port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
});

afterAll(() => {
  server.close();
});

/** Public for the first question, the loopback for every one after it. */
function rebinding(): ResolveHost {
  let calls = 0;
  return async () => (calls++ === 0 ? ['93.184.216.34'] : ['127.0.0.1']);
}

const BLOCK: EgressPolicy = { mode: 'block', allowHosts: new Set() };

describe('a connection pinned to the vetted address', () => {
  it('refuses a name that rebinds to a private address after the check', async () => {
    const resolve = rebinding();
    const url = `http://rebind.test:${port}/hook`;
    expect((await checkEgressTarget(url, BLOCK, resolve)).allowed).toBe(true);
    const before = hits;
    await expect(egressFetch(BLOCK, resolve)(url, { method: 'POST', headers: {}, body: '{}' })).rejects.toThrow(
      /egress policy: rebind\.test resolves to the internal address 127\.0\.0\.1/,
    );
    expect(hits).toBe(before);
  });

  it('connects to the address it resolved when the host is allowed', async () => {
    // The control: a pinned lookup does reach the server, so the refusal
    // above is the policy speaking, not a name that never resolved.
    const allowed: EgressPolicy = { mode: 'block', allowHosts: new Set(['rebind.test']) };
    const before = hits;
    const res = await egressFetch(allowed, async () => ['127.0.0.1'])(`http://rebind.test:${port}/hook`, { method: 'GET', headers: {} });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('internal');
    expect(hits).toBe(before + 1);
  });

  it('refuses a literal internal address, which gets no lookup at all', async () => {
    await expect(egressFetch(BLOCK)(`http://127.0.0.1:${port}/`, { method: 'GET', headers: {} })).rejects.toThrow(
      /egress policy/,
    );
  });

  it('sends a chat-channel message through the pinned connection', async () => {
    const resolve = rebinding();
    expect((await checkEgressTarget(`http://rebind.test:${port}/`, BLOCK, resolve)).allowed).toBe(true);
    const before = hits;
    await expect(providerFetch(BLOCK, resolve)(`http://rebind.test:${port}/hook`, { method: 'POST', headers: {}, body: '{}' })).rejects.toThrow(/egress policy/);
    expect(hits).toBe(before);
  });
});
