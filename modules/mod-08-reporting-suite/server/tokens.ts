import { createHmac } from 'node:crypto';
import { safeEqual } from './auth.js';

/**
 * Embed tokens — this module's own signed links, kept out of `auth.ts`, which
 * is a copy-in.
 *
 * An embed token signs a specific chart id, so a token minted for chart 3
 * only ever renders chart 3. It carries no expiry — an embed URL is a
 * long-lived capability; rotate SESSION_SECRET to revoke all of them. It is
 * MACed under SESSION_SECRET like the session, in a domain of its own
 * (`embed:`), so neither is a valid input to the other's verifier
 * (deploy/test/mac-domains.test.ts).
 */
export function createEmbedToken(secret: string, chartId: number): string {
  return createHmac('sha256', secret).update(`embed:chart:${chartId}`).digest('hex');
}

export function verifyEmbedToken(secret: string, chartId: number, token: unknown): boolean {
  if (typeof token !== 'string' || token.length === 0) return false;
  return safeEqual(token, createEmbedToken(secret, chartId));
}
