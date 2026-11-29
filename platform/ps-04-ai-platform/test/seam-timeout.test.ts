import { describe, expect, it } from 'vitest';
import { verifyIdentityToken, type SeamFetch } from '../server/auth.js';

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
    await expect(verifyIdentityToken('http://ps01.test', `token-${Date.now()}`, doFetch)).resolves.toBe(false);
    expect(seen).toBeInstanceOf(AbortSignal);
  });
});
