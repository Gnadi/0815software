import type { NextFunction, Request, Response } from 'express';
import { admit, type ServiceCaller } from './callers.js';

/**
 * Login rate limiting for sign-ins a module forwards on its users' behalf.
 *
 * Every SSO module calls `POST /api/login` from its own container
 * (`server/sso.ts`), so to the per-IP login bucket in `hardening.ts` every
 * person signing in through one module is ONE address. Twenty bad passwords
 * typed into that module in a minute — one careless user, or anyone on the
 * internet — and every real sign-in through it answered 429.
 *
 * A caller that proves it is a module of this stack granted the `login`
 * scope (its own token in `X-Service-Token`, checked against SERVICE_CALLERS
 * like every machine call) may therefore say whose sign-in this is, in
 * `X-Client-IP`: the address its own request came from. For such a request
 * the login bucket is keyed on that address AND the account being signed in
 * to, so one person's typos lock out only their own next attempts at their
 * own account. The module's own per-IP login limiter still bounds how fast
 * one address can try across accounts, and the per-account backoff
 * (`throttle.ts`) still bounds guessing at one account from many addresses.
 *
 * Without a token granted `login` the header is ignored — otherwise anyone,
 * or a module holding only `directory`, could pick a fresh bucket per request
 * by inventing addresses — and the request is limited per socket address
 * exactly as before.
 */

/** The header a module sets to the end user's address, next to `X-Service-Token`. */
export const CLIENT_IP_HEADER = 'x-client-ip';

/** POST /api/login and its sub-paths, normalised the way `hardening.ts` reads them. */
export function isLoginRequest(req: Request): boolean {
  const path = req.path.toLowerCase().replace(/\/+$/, '');
  return req.method === 'POST' && (path === '/api/login' || path.startsWith('/api/login/'));
}

/** Something shaped like an IPv4 or IPv6 address, short enough to be one. */
function plausibleIp(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 64 && /^[0-9a-fA-F:.]+$/.test(raw);
}

/** The scope a caller needs before its `X-Client-IP` is believed. */
export const LOGIN_SCOPE = 'login';

/**
 * The end user's address a trusted module forwarded, or null — no token, an
 * unknown one, one not granted `login`, or no usable header — when the
 * request is not one.
 */
export function forwardedClientIp(req: Request, callers: readonly ServiceCaller[]): string | null {
  if (!admit(callers, req.headers['x-service-token'], LOGIN_SCOPE).ok) return null;
  const ip = req.headers[CLIENT_IP_HEADER];
  return plausibleIp(ip) ? ip : null;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * The login bucket for forwarded sign-ins: `rpm` per (end-user address,
 * organization, email), with the same continuous refill and one-minute burst
 * as the per-IP bucket it stands in for. Mount after the JSON body parser.
 */
export function forwardedLoginLimiter(rpm: number, callers: readonly ServiceCaller[], now: () => number = Date.now) {
  const buckets = new Map<string, Bucket>();
  let prunedAt = -Infinity;
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!(rpm > 0) || !isLoginRequest(req)) return next();
    const ip = forwardedClientIp(req, callers);
    if (ip === null) return next();
    const b = (req.body ?? {}) as Record<string, unknown>;
    const field = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '');
    const key = `${ip}\n${field(b.org_slug)}\n${field(b.email)}`;
    const at = now();
    if (buckets.size > 10_000 && at - prunedAt > 60_000) {
      prunedAt = at;
      for (const [k, v] of buckets) if (at - v.updatedAt > 120_000) buckets.delete(k);
    }
    const bucket = buckets.get(key) ?? { tokens: rpm, updatedAt: at };
    bucket.tokens = Math.min(rpm, bucket.tokens + ((at - bucket.updatedAt) / 60_000) * rpm);
    bucket.updatedAt = at;
    buckets.set(key, bucket);
    if (bucket.tokens < 1) {
      res.setHeader('Retry-After', '60');
      res.status(429).json({ error: 'Too many requests' });
      return;
    }
    bucket.tokens -= 1;
    next();
  };
}
