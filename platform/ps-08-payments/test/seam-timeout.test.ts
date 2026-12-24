import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { sessionCookieOf, sessionCookie, verifyIdentityToken, type SeamFetch } from '../server/auth.js';

/**
 * The request waits on PS-01's verdict. Without a deadline on that call, a
 * PS-01 that accepts the connection and never answers hangs every request that
 * arrives with a seam token.
 */
describe('identity seam', () => {
  it('bounds the verify call with an abort signal and fails closed when it fires', async () => {
    let seen: AbortSignal | undefined;
    const doFetch: SeamFetch = (_url, init) => {
      seen = init?.signal;
      return Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
    };
    await expect(verifyIdentityToken('http://ps01.test', 'acme', `token-${Date.now()}`, doFetch)).resolves.toBe(false);
    expect(seen).toBeInstanceOf(AbortSignal);
  });

  it('takes an administrator of its own organization, and of no other', async () => {
    // Every organization's owner holds `platform:admin` — of their own.
    const from = (org_slug?: string): SeamFetch => async () => ({ ok: true, status: 200, json: async () => ({ valid: true, org_slug, permissions: ['platform:admin'], claims: { userId: 7 } }) });
    const ask = (org: string | undefined, verdict?: string) => verifyIdentityToken('http://ps01.test', org, `t-${org}-${verdict}`, from(verdict));
    await expect(ask('acme', 'acme')).resolves.toBe(true);
    await expect(ask('acme', 'globex')).resolves.toBe(false);
    // A PS-01 that does not say, or a service that was not told which one: nobody.
    await expect(ask('acme', undefined)).resolves.toBe(false);
    await expect(ask(undefined, 'acme')).resolves.toBe(false);
    await expect(ask(undefined, undefined)).resolves.toBe(false);
  });
});

describe('the session cookie', () => {
  const name = sessionCookie({ secureCookie: false, sessionTtlMs: 1000 } as never, 'tok').split('=')[0]!;
  const read = (method: string, headers: Record<string, string>, answered?: string) =>
    sessionCookieOf({
      method,
      host: 'app.firma.test',
      headers: { host: 'app.firma.test', cookie: `${name}=tok`, ...headers },
      res: { getHeader: () => answered },
    } as unknown as Request);

  it('counts on a write only from a page of this address — a sibling subdomain is not one', () => {
    expect(read('POST', { origin: 'https://app.firma.test', 'sec-fetch-site': 'same-origin' })).toBe('tok');
    expect(read('POST', { origin: 'https://shop.firma.test', 'sec-fetch-site': 'same-site' })).toBeUndefined();
    expect(read('DELETE', { 'sec-fetch-site': 'same-site' })).toBeUndefined();
    expect(read('POST', { origin: 'null' })).toBeUndefined();
    // Listed in CORS_ORIGINS: hardening.ts has answered it by name already.
    expect(read('POST', { origin: 'https://desk.firma.test' }, 'https://desk.firma.test')).toBe('tok');
    // Not a browser, or only reading.
    expect(read('POST', {})).toBe('tok');
    expect(read('GET', { origin: 'https://shop.firma.test' })).toBe('tok');
  });
});
