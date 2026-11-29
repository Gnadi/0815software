import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { httpPost, Transport } from '../server/transport.js';

/**
 * The egress check vets the configured URL only. If the real client followed
 * a 302, any target could bounce the call on to an internal address nobody
 * checked — so the redirect must come back as an answer, not be followed.
 */

let internalHits = 0;
let internal: Server;
let bouncer: Server;
let bouncerUrl = '';

const listen = (server: Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

beforeAll(async () => {
  internal = createServer((_req, res) => {
    internalHits++;
    res.end('internal');
  });
  const internalPort = await listen(internal);
  bouncer = createServer((req, res) => {
    req.resume();
    res.writeHead(302, { location: `http://127.0.0.1:${internalPort}/latest/meta-data` }).end();
  });
  bouncerUrl = `http://127.0.0.1:${await listen(bouncer)}/hook`;
});

afterAll(() => {
  internal.close();
  bouncer.close();
});

describe('outbound redirects', () => {
  it('does not follow a 302 to an internal address', async () => {
    const res = await httpPost(bouncerUrl, '<ebics/>');
    expect(res.status).toBe(302);
    expect(internalHits).toBe(0);
  });
});

describe('transport timeout', () => {
  it('aborts the POST itself, not only the wait for it', async () => {
    let seen: AbortSignal | undefined;
    const transport = new Transport({
      timeoutMs: 20,
      // A bank that never answers: only the signal can end this request.
      post: (_url, _body, signal) => {
        seen = signal;
        return new Promise(() => undefined);
      },
    });
    await expect(transport.send('https://bank.example/ebics', '<ebics/>')).rejects.toThrow(/could not be reached/);
    expect(seen?.aborted).toBe(true);
  });
});
