import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { isAccessLevel, permits, type AccessLevel } from '@0815software/platform-clients';
import { accessPolicy } from './access.js';

export interface AuthConfig {
  username: string;
  password: string;
  secret: string;
  ttlHours: number;
  secureCookie: boolean;
}

export const COOKIE_NAME = 'mod04_session';

/**
 * The session MAC, and the only HMAC this file computes.
 *
 * `session.` is its domain. The same SESSION_SECRET also signs handoff tickets
 * (`handoff.`, server/handoff.ts) and, in some modules, links handed to people
 * outside (`server/tokens.ts`); without a domain of its own, any of those whose
 * payload happened to look like a session would BE one. Every kind of token a
 * module signs has a distinct domain — deploy/test/mac-domains.test.ts holds
 * every module to that.
 */
function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(`session.${payload}`).digest('hex');
}

/** Constant-time string compare — exported for a module's own `server/tokens.ts`. */
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * Stateless session token:
 * "<expiryMillis>.<actor base64url>.<access>.<hmac('session.' + payload)>".
 *
 * The actor is who logged in: with SSO configured, the identity PS-01 itself
 * validated; standalone, the local admin. Without it this module's audit
 * entries and history rows would all read "admin" — true, and useless for
 * answering who changed something. The access level is the one PS-01 granted
 * (`server/access.ts`); the local admin always manages.
 */
export function createToken(
  config: AuthConfig,
  actor: string = config.username,
  now = Date.now(),
  access: AccessLevel = 'manage',
): string {
  const payload = `${now + config.ttlHours * 3600_000}.${Buffer.from(actor, 'utf8').toString('base64url')}.${access}`;
  return `${payload}.${sign(payload, config.secret)}`;
}

export interface Session {
  /** Who this session belongs to — a PS-01 identity, or the local admin. */
  actor: string;
  /**
   * What they may do here (`server/access.ts`). The local admin always
   * manages; a PS-01 identity gets what its `module:` permissions grant.
   */
  access: AccessLevel;
}

/** Verify a token and return whose it is, or null. */
export function readToken(config: AuthConfig, token: string, now = Date.now()): Session | null {
  const parts = token.split('.');
  // One shape only. The formats from before the actor and the access level
  // were carried were MACed without the `session.` domain, so no token of
  // theirs can verify any more — accepting their shape would only keep a
  // parser for input that is always refused.
  if (parts.length !== 4) return null;
  const [expiry, actorPart, access, mac] = parts as [string, string, string, string];
  if (!/^\d+$/.test(expiry) || Number(expiry) < now) return null;
  if (!safeEqual(mac, sign(`${expiry}.${actorPart}.${access}`, config.secret))) return null;
  if (!isAccessLevel(access)) return null;
  const actor = Buffer.from(actorPart, 'base64url').toString('utf8');
  return actor === '' ? null : { actor, access };
}

export function verifyToken(config: AuthConfig, token: string, now = Date.now()): boolean {
  return readToken(config, token, now) !== null;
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

export function checkCredentials(config: AuthConfig, username: unknown, password: unknown): boolean {
  return (
    typeof username === 'string' &&
    typeof password === 'string' &&
    safeEqual(username, config.username) &&
    safeEqual(password, config.password)
  );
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

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Is this a state-changing request a browser sent on behalf of ANOTHER site?
 *
 * The session is a cookie, and the browser attaches it to whatever page makes
 * the request. `SameSite=Lax` keeps it off cross-site subresource and fetch
 * writes, but not off a sibling subdomain (same SITE, other origin — every
 * module of a stack is one), and not in a browser that ignores the attribute.
 * So a write must also come from a page we know: this origin, or one the
 * operator named (the CORS allow-list, the shells in SHELL_ORIGIN).
 *
 * `Origin` is what browsers send on every non-GET fetch and form post; the
 * host is compared, not the scheme, because TLS ends at the stack's proxy and
 * the module sees plain HTTP. Without it, `Sec-Fetch-Site` must say
 * `same-origin`. With neither header the caller is not a browser — a shell's
 * server replaying an issued session, a script with a cookie jar — and a
 * forged cross-site request is exactly what cannot omit both, so it passes.
 * `Origin: null` (sandboxed frames, opaque redirects) is refused: it names no
 * page at all.
 */
export function crossSiteWrite(
  req: Pick<Request, 'method' | 'headers'> & { host?: string },
  allowedOrigins: readonly string[] = [],
): boolean {
  if (SAFE_METHODS.has(req.method.toUpperCase())) return false;
  const origin = req.headers.origin;
  if (typeof origin === 'string') {
    if (allowedOrigins.includes(origin)) return false;
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      return true;
    }
    return host === '' || (host !== req.headers.host && host !== req.host);
  }
  const site = req.headers['sec-fetch-site'];
  return typeof site === 'string' && site !== 'same-origin';
}

export interface GateOptions {
  /** Origins besides this one whose pages may write: CORS_ORIGINS and SHELL_ORIGIN. */
  allowedOrigins?: readonly string[];
  /** The access policy; `server/access.ts` unless a test stands one in. */
  policy?: (method: string, path: string) => AccessLevel;
}

/**
 * Session gate. Publishes the caller on `res.locals.actor`, which is what the
 * routes stamp onto audit events and the module's own history rows, and their
 * level on `res.locals.access`.
 *
 * It is also the ONLY place access is enforced: every request is held against
 * `server/access.ts` before any route sees it — reads need `view`, writes need
 * `edit`, and the actions that file names need what it says. Enforcing it here
 * rather than route by route is the point: a route added later is protected by
 * the default without anyone remembering to protect it. A write another site's
 * page made with the person's cookie is refused here too (`crossSiteWrite`).
 */
export function requireAuth(config: AuthConfig, { allowedOrigins = [], policy = accessPolicy }: GateOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const session = token ? readToken(config, token) : null;
    if (session) {
      if (crossSiteWrite(req, allowedOrigins)) {
        res.status(403).json({ error: 'Cross-site request refused' });
        return;
      }
      const required = policy(req.method, req.baseUrl + req.path);
      if (!permits(session.access, required)) {
        res.status(403).json({ error: 'Insufficient access', required, access: session.access });
        return;
      }
      res.locals.actor = session.actor;
      res.locals.access = session.access;
      next();
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
  };
}

/** Who is making the current request; the local admin when nothing said. */
export function actorOf(res: Response, config: AuthConfig): string {
  const actor = res.locals.actor as unknown;
  return typeof actor === 'string' && actor !== '' ? actor : config.username;
}

/** What the current request may do; the local admin's level when nothing said. */
export function accessOf(res: Response): AccessLevel {
  const access = res.locals.access as unknown;
  return isAccessLevel(access) ? access : 'manage';
}
