import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { admit, type Admission, type ServiceCaller } from './callers.js';

export interface AuthConfig {
  username: string;
  password: string;
  secret: string;
  ttlHours: number;
  secureCookie: boolean;
  /**
   * The machines that may call this service, each with its own token and
   * scopes (SERVICE_CALLERS, server/callers.ts).
   */
  callers: readonly ServiceCaller[];
  /**
   * Identity seam: when set, a Bearer token that is not this service's own
   * admin token is verified against PS-01 (`POST {identityUrl}/api/tokens/verify`)
   * so PS-01-issued end-user sessions are accepted. Unset = standalone mode.
   */
  identityUrl?: string;
  /**
   * IDENTITY_ORG: whose administrators may run this service. Every PS-01
   * organization has an owner with `platform:admin` — of their own
   * organization; without this name, the owner of any second one would be
   * admin here. A verdict that does not name it is refused.
   */
  identityOrg?: string;
}

/** Minimal fetch surface for the identity-seam verification call. */
export type SeamFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/** Permission a PS-01 principal must hold to act through this service's seam. */
export const REQUIRED_SEAM_PERMISSION = 'platform:admin';

const SEAM_CACHE_TTL_MS = 30_000;
// The request waits on this call, so a PS-01 that never answers would hang
// every seam-authenticated request with it; a timeout fails it closed instead.
const SEAM_TIMEOUT_MS = 5_000;
const seamCache = new Map<string, { principal: string | null; expires: number }>();

/**
 * Verify a token against PS-01's cross-service contract. The principal must
 * hold `platform:admin` — a merely valid session is not enough. Verdicts are
 * cached briefly so a busy session doesn't verify on every request.
 * Never throws.
 */
export async function verifyIdentityToken(
  identityUrl: string,
  identityOrg: string | undefined,
  token: string,
  doFetch: SeamFetch,
): Promise<boolean> {
  return (await verifyIdentityPrincipal(identityUrl, identityOrg, token, doFetch)) !== null;
}

/**
 * The same verification, answering WHO: `ps-01:user:<id>` for a person's
 * session, `ps-01:api-key` for a PS-01 machine key (which names no one), null
 * when refused. A prune of the audit log is itself an audited act, and filing
 * it under this service's own name said nothing about who ordered it.
 */
export async function verifyIdentityPrincipal(
  identityUrl: string,
  identityOrg: string | undefined,
  token: string,
  doFetch: SeamFetch,
): Promise<string | null> {
  const cacheKey = `${identityUrl}\n${identityOrg ?? ''}\n${token}`;
  const cached = seamCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.principal;
  try {
    const res = await doFetch(`${identityUrl.replace(/\/+$/, '')}/api/tokens/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(SEAM_TIMEOUT_MS),
    });
    let principal: string | null = null;
    if (res.ok) {
      const verdict = (await res.json()) as { valid?: boolean; org_slug?: string; permissions?: string[]; claims?: { userId?: unknown } };
      const ok =
        verdict.valid === true &&
        identityOrg !== undefined &&
        verdict.org_slug === identityOrg &&
        Array.isArray(verdict.permissions) &&
        verdict.permissions.includes(REQUIRED_SEAM_PERMISSION);
      const userId = verdict.claims?.userId;
      if (ok) principal = Number.isSafeInteger(userId) ? `ps-01:user:${userId as number}` : 'ps-01:api-key';
    }
    if (seamCache.size > 5_000) seamCache.clear();
    seamCache.set(cacheKey, { principal, expires: Date.now() + SEAM_CACHE_TTL_MS });
    return principal;
  } catch {
    return null;
  }
}

export const COOKIE_NAME = 'ps07_session';
export const SERVICE_HEADER = 'x-service-token';

export function nowIso(ms: number = Date.now()): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function hmacSign(payload: string, secret: string): string {
  return sign(payload, secret);
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

// ── Admin session: stateless HMAC token "<expiryMillis>.<hmac>" ────────

export function createToken(config: AuthConfig, now = Date.now()): string {
  const expiry = String(now + config.ttlHours * 3600_000);
  return `${expiry}.${sign(expiry, config.secret)}`;
}

export function verifyToken(config: AuthConfig, token: string, now = Date.now()): boolean {
  const dot = token.indexOf('.');
  if (dot < 1) return false;
  const expiry = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  if (!/^\d+$/.test(expiry) || Number(expiry) < now) return false;
  return safeEqual(mac, sign(expiry, config.secret));
}

export function checkCredentials(config: AuthConfig, username: unknown, password: unknown): boolean {
  return (
    typeof username === 'string' &&
    typeof password === 'string' &&
    safeEqual(username, config.username) &&
    safeEqual(password, config.password)
  );
}

/**
 * Admit a machine call (`X-Service-Token`) for one scope: 401 when the token
 * is missing or nobody's, 403 when its caller was not granted the scope.
 */
export function admitService(config: AuthConfig, provided: unknown, scope: string): Admission {
  return admit(config.callers, provided, scope);
}

// ── Cookie / bearer helpers ────────────────────────────────────────────

export function parseBearer(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

/**
 * Percent-decode a cookie value, keeping the raw text when the encoding is
 * malformed.
 *
 * `decodeURIComponent` THROWS a URIError on a stray percent sign, and a cookie
 * is attacker-controlled text that a browser then replays on every single
 * request for the whole TTL. Unguarded, that throw escapes the session
 * middleware, so a client holding one corrupt byte gets a 500 on every
 * request instead of the 401 that would send it back to the login page — a
 * session that can neither authenticate nor recover, and an error page where
 * the deployment's monitoring expects an auth failure. Undecodable bytes are
 * not a valid signed token either, so handing them on verbatim fails
 * verification and lands on the same 401 as any other bad cookie.
 */
function decodeCookieValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) cookies[part.slice(0, eq).trim()] = decodeCookieValue(part.slice(eq + 1).trim());
  }
  return cookies;
}

/**
 * The session token in the cookie — unless another site's page sent it.
 *
 * `SameSite=Lax` keeps the cookie off foreign sites but not off a sibling
 * subdomain, and every module of a stack is one: a script on the public shop
 * could have a signed-in administrator's browser write here. Browsers name the
 * page in `Origin` on every write, or say `Sec-Fetch-Site`; an origin the
 * operator listed in CORS_ORIGINS was answered by hardening.ts already and
 * passes. Without either header the caller is not a browser.
 */
export function sessionCookieOf(req: Request): string | undefined {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (token === undefined || req.method === 'GET' || req.method === 'HEAD') return token;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (req.res?.getHeader('Access-Control-Allow-Origin') === origin) return token;
    const host = URL.canParse(origin) ? new URL(origin).host : '';
    return host !== '' && (host === req.headers.host || host === req.host) ? token : undefined;
  }
  const site = req.headers['sec-fetch-site'];
  return site === undefined || site === 'same-origin' ? token : undefined;
}

export function sessionCookie(config: AuthConfig, token: string): string {
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${config.ttlHours * 3600}`,
  ];
  if (config.secureCookie) attrs.push('Secure');
  return attrs.join('; ');
}

export function clearedCookie(): string {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/**
 * Who the gate let through, for the events this service writes about its own
 * operation. `service` only when nothing named a caller — never for a request
 * that came through `requireAuth`, which always sets one.
 */
export function principalOf(res: Response): string {
  const principal = res.locals.principal as unknown;
  return typeof principal === 'string' && principal !== '' ? principal : 'service';
}

/**
 * Admin gate: a valid session cookie or `Authorization: Bearer <token>`.
 * Puts the caller in `res.locals.principal` (see `principalOf`).
 */
export function requireAuth(config: AuthConfig, seam?: { fetch?: SeamFetch }) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = parseBearer(req.headers.authorization) ?? sessionCookieOf(req);
    if (token && verifyToken(config, token)) {
      res.locals.principal = config.username;
      next();
      return;
    }
    if (token && config.identityUrl) {
      const doFetch = seam?.fetch ?? (globalThis.fetch as unknown as SeamFetch);
      void verifyIdentityPrincipal(config.identityUrl, config.identityOrg, token, doFetch)
        .then((principal) => {
          if (principal === null) {
            res.status(401).json({ error: 'Authentication required' });
            return;
          }
          res.locals.principal = principal;
          next();
        })
        .catch(() => res.status(401).json({ error: 'Authentication required' }));
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
  };
}
