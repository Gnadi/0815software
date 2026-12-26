import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type Database from 'better-sqlite3';
import type { Request } from 'express';

export interface SessionConfig {
  secret: string;
  ttlHours: number;
  secureCookie: boolean;
}

export const COOKIE_NAME = 'mod01_session';

const SCRYPT_KEYLEN = 64;

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

// ── Password hashing (node built-in scrypt, no extra dependencies) ─────
//
// ASYNCHRONOUS ON PURPOSE. scrypt is deliberately expensive (~90ms a call) and
// `scryptSync` spends all of it on the event loop, so while one customer's
// password is being checked this single-threaded server answers nobody — not
// the other logins, not the pages everyone already signed in is loading. The
// callback form runs the same work on libuv's threadpool instead, which is why
// everything that hashes a password here is async up to the request handler.

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

/** Hash a password as "scrypt:<salt hex>:<derived key hex>". */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT_KEYLEN);
  return `scrypt:${salt.toString('hex')}:${key.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, keyHex] = stored.split(':');
  if (scheme !== 'scrypt' || !saltHex || !keyHex) return false;
  const key = await scryptAsync(password, Buffer.from(saltHex, 'hex'), SCRYPT_KEYLEN);
  return safeEqual(key, Buffer.from(keyHex, 'hex'));
}

/**
 * A hash of a random password, used to burn the same scrypt work when a
 * login hits an unknown email — so response timing does not reveal
 * whether an account exists. Memoized, so the cost is paid once.
 */
let dummyHash: Promise<string> | null = null;
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
  return dummyHash;
}

// ── HMAC-signed session token, revocable ────────────────────────────────
// Token: "<customerId>.<tokenVersion>.<expiryMillis>.<session id>.<hmac('session.' + payload)>".
// The token version is stored per customer and bumped on password change,
// which invalidates every previously issued token for that account — that is
// also what "sign out everywhere" does. The session id names a row in the
// ledger below, which is what signing out revokes.

// MACed in the `session.` domain: SESSION_SECRET signs other things too, and
// only a domain of its own keeps any of them from also being a valid session
// (deploy/test/mac-domains.test.ts).
function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(`session.${payload}`).digest('hex');
}

export interface SessionClaims {
  customerId: number;
  tokenVersion: number;
  /** The ledger row (`openLedger`) this session is. */
  sessionId: string;
}

/** Open a session in the ledger and sign a token naming it. */
export function createToken(
  config: SessionConfig,
  ledger: SessionLedger,
  claims: Omit<SessionClaims, 'sessionId'>,
  now = Date.now(),
): string {
  const expiry = now + config.ttlHours * 3600_000;
  const sessionId = ledger.open(String(claims.customerId), expiry, now);
  const payload = `${claims.customerId}.${claims.tokenVersion}.${expiry}.${sessionId}`;
  return `${payload}.${sign(payload, config.secret)}`;
}

export function verifyToken(
  config: SessionConfig,
  token: string,
  now = Date.now(),
): SessionClaims | null {
  const parts = token.split('.');
  if (parts.length !== 5) return null;
  const [id, version, expiry, sessionId, mac] = parts as [string, string, string, string, string];
  if (!/^\d+$/.test(id) || !/^\d+$/.test(version) || !/^\d+$/.test(expiry)) return null;
  if (!/^[A-Za-z0-9_-]{22}$/.test(sessionId)) return null;
  if (Number(expiry) < now) return null;
  const expected = sign(`${id}.${version}.${expiry}.${sessionId}`, config.secret);
  if (!safeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  return { customerId: Number(id), tokenVersion: Number(version), sessionId };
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

// ── Session ledger ─────────────────────────────────────────────────────
//
// A signed token alone cannot be taken back: signing out only cleared the
// cookie, so a copy of it stayed good for the whole SESSION_TTL_HOURS. Each
// session is therefore also a row here, the token names it, and a request
// whose row is missing or revoked is a 401. Expired rows are pruned.

export interface SessionLedger {
  /** Record a new session for `subject`; its id, to sign into the token. */
  open(subject: string, expiresAt: number, now?: number): string;
  /** Is this session still live — known, not revoked, not expired? */
  isLive(id: string, now?: number): boolean;
  /** End one session (signing out). */
  revoke(id: string, now?: number): void;
  /** End every session of one subject; how many were live. */
  revokeSubject(subject: string, now?: number): number;
}

const LEDGER_PRUNE_INTERVAL_MS = 60_000;

export function openLedger(db: Database.Database): SessionLedger {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id          TEXT PRIMARY KEY,
      subject     TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL,
      revoked_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_subject ON sessions (subject);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
  `);
  const live = db.prepare('SELECT 1 FROM sessions WHERE id = ? AND revoked_at IS NULL AND expires_at >= ?');
  let prunedAt = -Infinity;
  return {
    open(subject, expiresAt, now = Date.now()) {
      if (now - prunedAt >= LEDGER_PRUNE_INTERVAL_MS) {
        prunedAt = now;
        db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
      }
      const id = randomBytes(16).toString('base64url');
      db.prepare('INSERT INTO sessions (id, subject, created_at, expires_at) VALUES (?, ?, ?, ?)').run(id, subject, now, expiresAt);
      return id;
    },
    isLive(id, now = Date.now()) {
      return live.get(id, now) !== undefined;
    },
    revoke(id, now = Date.now()) {
      db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id);
    },
    revokeSubject(subject, now = Date.now()) {
      return db
        .prepare('UPDATE sessions SET revoked_at = ? WHERE subject = ? AND revoked_at IS NULL AND expires_at >= ?')
        .run(now, subject, now).changes;
    },
  };
}

// ── Cookie helpers ─────────────────────────────────────────────────────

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

export function sessionCookie(config: SessionConfig, token: string): string {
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
