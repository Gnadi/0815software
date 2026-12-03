import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface AuthConfig {
  username: string;
  password: string;
  secret: string;
  ttlHours: number;
  secureCookie: boolean;
}

export const COOKIE_NAME = 'mod07_session';

// MACed in the `session.` domain; the guest tokens in tokens.ts have domains
// of their own under the same secret (deploy/test/mac-domains.test.ts).
function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(`session.${payload}`).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/** Stateless admin session token: "<expiryMillis>.<hmac('session.' + expiryMillis)>". */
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

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Is this a state-changing request a browser sent on behalf of ANOTHER site?
 *
 * The session is a cookie, and the browser attaches it to whatever page makes
 * the request. `SameSite=Lax` keeps it off cross-site subresource and fetch
 * writes, but not off a sibling subdomain (same SITE, other origin — every
 * module of a stack is one), and not in a browser that ignores the attribute.
 * So a write must also come from a page we know: this origin, or one the
 * operator named (the CORS allow-list).
 *
 * `Origin` is what browsers send on every non-GET fetch and form post; the
 * host is compared, not the scheme, because TLS ends at the stack's proxy and
 * the module sees plain HTTP. Without it, `Sec-Fetch-Site` must say
 * `same-origin`. With neither header the caller is not a browser — a shell's
 * script with a cookie jar — and a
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

export function requireAuth(config: AuthConfig, allowedOrigins: readonly string[] = []) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    if (token && verifyToken(config, token)) {
      if (crossSiteWrite(req, allowedOrigins)) {
        res.status(403).json({ error: 'Cross-site request refused' });
        return;
      }
      next();
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
  };
}
