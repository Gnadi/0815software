import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { isAccessLevel, permits, type AccessLevel } from '@0815software/platform-clients';
import { accessPolicy } from './access.js';

export interface AuthConfig {
  username: string;
  password: string;
  secret: string;
  ttlHours: number;
  secureCookie: boolean;
  /** How often a PS-01-linked session is asked about again (SESSION_REVALIDATE_SECONDS, default 60). */
  revalidateSeconds?: number;
  /** How long a session outlives an unreachable PS-01 (SESSION_REVALIDATE_GRACE_SECONDS, default 900). */
  revalidateGraceSeconds?: number;
}

export const COOKIE_NAME = 'mod03_session';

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
 * Session token: "<expiryMillis>.<session id>.<hmac('session.' + payload)>".
 *
 * The token only NAMES a session; the session itself is a row in this
 * module's `sessions` table, and that row is what a request is held against.
 * A stateless token could not be taken back: signing out only cleared the
 * cookie, so a copied cookie — and the session of a person disabled in PS-01,
 * or whose grant was removed — stayed good for the whole SESSION_TTL_HOURS.
 * With the row, signing out revokes it, an unknown or revoked id is a 401,
 * and the level can be lowered while the session runs.
 */
export function createToken(config: AuthConfig, id: string, expiresAt: number): string {
  const payload = `${expiresAt}.${id}`;
  return `${payload}.${sign(payload, config.secret)}`;
}

/** Verify a token's MAC and expiry; the id it names, or null. Says nothing about revocation. */
export function readToken(config: AuthConfig, token: string, now = Date.now()): { id: string; expiresAt: number } | null {
  const parts = token.split('.');
  // One shape only. Every earlier shape carried the actor and level in the
  // token itself; none of them names a session row, so none can verify.
  if (parts.length !== 3) return null;
  const [expiry, id, mac] = parts as [string, string, string];
  if (!/^\d+$/.test(expiry) || Number(expiry) < now) return null;
  if (!/^[A-Za-z0-9_-]{22}$/.test(id)) return null;
  if (!safeEqual(mac, sign(`${expiry}.${id}`, config.secret))) return null;
  return { id, expiresAt: Number(expiry) };
}

export interface Session {
  /** The row in `sessions` — what signing out revokes. */
  id: string;
  /** Who this session belongs to — a PS-01 identity, or the local admin. */
  actor: string;
  /**
   * What they may do here (`server/access.ts`). The local admin always
   * manages; a PS-01 identity gets what its `module:` permissions grant, as
   * of the last time PS-01 was asked (`SessionCheck`).
   */
  access: AccessLevel;
}

/**
 * How a session is tied to PS-01, so it can be asked again while it runs.
 *
 * `token`: a direct SSO login — the PS-01 session token that validated it,
 * re-presented to `POST /api/tokens/verify`. That answer covers everything:
 * a disabled account, a password change or "sign out everywhere" in PS-01
 * (token_version), a changed grant. `directory`: a session a shell asked for
 * (handoff.ts) — the module never saw a PS-01 token for it, so it asks PS-01's
 * directory, with the machine token, which levels this email holds here.
 * That covers a disabled account, a changed grant, and — through the time the
 * directory names — a password change or "sign out everywhere" since.
 */
export type SessionLink =
  | { kind: 'token'; token: string }
  | { kind: 'directory'; email: string }
  // A PS-01 delegation presented at /mcp (server/mcp.ts) — asked about, never kept on a session.
  | { kind: 'delegation'; token: string };

/** PS-01's answer about one session: still good (at this level), over, or unknown for now. */
export type SessionVerdict =
  // `actor`: who a delegation stands for — the one link that does not name its person.
  // `signedOutAt`: from a directory answer — what the person had open before then is over.
  | { status: 'valid'; access: AccessLevel; actor?: string; signedOutAt?: number | null }
  | { status: 'ended' }
  | { status: 'unreachable' };

/** Asks PS-01 about a session (`sso.ts: buildSessionCheck`); null standalone. */
export type SessionCheck = (link: SessionLink) => Promise<SessionVerdict>;

/** One live session as a manager sees it — never its id, which is half a credential. */
export interface SessionSummary {
  actor: string;
  access: AccessLevel;
  created_at: string;
  last_seen: string;
}

export interface Sessions {
  readonly config: AuthConfig;
  /** Start a session; the token to put in the cookie. `link` is ignored without a PS-01 check. */
  create(actor: string, access: AccessLevel, link?: SessionLink | null, now?: number): string;
  /** The session a token names, re-checked against PS-01 when it is due; null when it is over. */
  read(token: string, now?: number): Promise<Session | null>;
  /**
   * The person got a new PS-01 token in exchange for the one this session was
   * opened with — signing out everywhere else, switching the second factor on.
   * The old one is over there, and without this so would the session be.
   */
  relink(id: string, token: string, now?: number): void;
  /** End one session, naming who ended it. */
  revoke(id: string, by: string, now?: number): void;
  /**
   * End what one person has open here: their sessions, and whatever else was
   * registered with `alsoEnd`. How many of each were live.
   */
  revokeActor(actor: string, by: string, now?: number): { sessions: number; keys: number };
  /**
   * Something besides a session that lets a person in and ends with them — the
   * personal MCP keys (server/mcp.ts). A thief's first move with a stolen
   * session is a key that outlives it.
   */
  alsoEnd(end: (actor: string, by: string, now: number) => number): void;
  /** Who is signed in, for a manager. */
  live(now?: number): SessionSummary[];
}

interface SessionRow {
  id: string;
  actor: string;
  access: string;
  ceiling: string;
  created_at: number;
  expires_at: number;
  last_seen: number;
  revoked_at: number | null;
  link_kind: string | null;
  link_data: string | null;
  checked_at: number;
}

/** Writing `last_seen` on every request would be a write per read; once a minute says enough. */
const LAST_SEEN_RESOLUTION_MS = 60_000;
const SESSION_PRUNE_INTERVAL_MS = 60_000;

/**
 * The PS-01 token is kept encrypted under a key derived from SESSION_SECRET.
 * It is a bearer credential for the person at PS-01 itself; a database file
 * — and every backup of it — must not hand one out to whoever reads it. The
 * secret lives in the environment, never beside the database.
 */
function linkKey(secret: string): Buffer {
  return createHash('sha256').update(`session-link.${secret}`).digest();
}

function seal(text: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', linkKey(secret), iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}

function unseal(sealed: string, secret: string): string | null {
  try {
    const [iv, tag, body] = sealed.split('.').map((part) => Buffer.from(part, 'base64url')) as [Buffer, Buffer, Buffer];
    const decipher = createDecipheriv('aes-256-gcm', linkKey(secret), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

const lowerOf = (a: AccessLevel, b: AccessLevel): AccessLevel => (permits(a, b) ? b : a);

/**
 * The module's sessions, in its own database.
 *
 * With a PS-01 check (SSO configured) a linked session is asked about again
 * once `revalidateSeconds` have passed, on the request that finds it due —
 * so a disabled person is out, and a lowered grant lowered, within that
 * window. The level never rises above what the session started with (a
 * shell that asked for `view` keeps `view`). PS-01 not answering is not a
 * verdict: the session carries on, at its last known level, until
 * `revalidateGraceSeconds` after the last answer — then it is refused until
 * PS-01 answers again. The trade-off is deliberate: an identity outage of a
 * few minutes does not sign the whole company out, and a disabled person
 * keeps access for at most window + grace rather than for the session's life.
 */
export function openSessions(
  db: Database.Database,
  config: AuthConfig,
  check: SessionCheck | null = null,
  clock: () => number = Date.now,
): Sessions {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id          TEXT PRIMARY KEY,
      actor       TEXT NOT NULL,
      access      TEXT NOT NULL,
      ceiling     TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL,
      last_seen   INTEGER NOT NULL,
      revoked_at  INTEGER,
      revoked_by  TEXT,
      link_kind   TEXT,
      link_data   TEXT,
      checked_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_actor ON sessions (actor);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
  `);
  const interval = (config.revalidateSeconds ?? 60) * 1000;
  const grace = (config.revalidateGraceSeconds ?? 900) * 1000;
  const byId = db.prepare('SELECT * FROM sessions WHERE id = ?');
  const inFlight = new Map<string, Promise<SessionVerdict>>();
  const others: ((actor: string, by: string, now: number) => number)[] = [];
  let prunedAt = -Infinity;

  const prune = (now: number): void => {
    if (now - prunedAt < SESSION_PRUNE_INTERVAL_MS) return;
    prunedAt = now;
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  };

  const revoke = (id: string, by: string, now: number): void => {
    db.prepare('UPDATE sessions SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL').run(now, by, id);
  };

  const linkOf = (row: SessionRow): SessionLink | null => {
    if (row.link_kind === 'directory' && row.link_data) return { kind: 'directory', email: row.link_data };
    if (row.link_kind === 'token' && row.link_data) {
      const token = unseal(row.link_data, config.secret);
      return token === null ? null : { kind: 'token', token };
    }
    return null;
  };

  /** One question to PS-01 per session at a time, however many requests find it due. */
  const ask = (id: string, link: SessionLink, checker: SessionCheck): Promise<SessionVerdict> => {
    let pending = inFlight.get(id);
    if (!pending) {
      pending = checker(link)
        .catch((): SessionVerdict => ({ status: 'unreachable' }))
        .finally(() => inFlight.delete(id));
      inFlight.set(id, pending);
    }
    return pending;
  };

  return {
    config,

    create(actor, access, link = null, now = clock()) {
      if (actor === '') throw new Error('session actor must not be empty');
      prune(now);
      const id = randomBytes(16).toString('base64url');
      const expiresAt = now + config.ttlHours * 3600_000;
      const kept = check && link && link.kind !== 'delegation' ? link : null;
      const data = kept === null ? null : kept.kind === 'token' ? seal(kept.token, config.secret) : kept.email;
      db.prepare(
        `INSERT INTO sessions (id, actor, access, ceiling, created_at, expires_at, last_seen, link_kind, link_data, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, actor, access, access, now, expiresAt, now, kept?.kind ?? null, data, now);
      return createToken(config, id, expiresAt);
    },

    async read(token, now = clock()) {
      const parsed = readToken(config, token, now);
      if (!parsed) return null;
      let row = byId.get(parsed.id) as SessionRow | undefined;
      if (!row || row.revoked_at !== null || row.expires_at < now) return null;
      if (!isAccessLevel(row.access) || !isAccessLevel(row.ceiling)) return null;
      const link = check ? linkOf(row) : null;
      if (check && link && now - row.checked_at >= interval) {
        const verdict = await ask(row.id, link, check);
        const overtaken = verdict.status === 'valid' && verdict.signedOutAt != null && row.created_at < verdict.signedOutAt;
        if (verdict.status === 'ended' || overtaken) {
          const after = byId.get(row.id) as SessionRow | undefined;
          if (!after || after.revoked_at !== null || after.link_data === row.link_data) {
            revoke(row.id, 'ps-01', now);
            return null;
          }
          // The answer is about a token this session has exchanged meanwhile (`relink`).
          row = after;
        }
        if (verdict.status === 'valid') {
          const access = lowerOf(row.ceiling as AccessLevel, verdict.access);
          db.prepare('UPDATE sessions SET access = ?, checked_at = ? WHERE id = ?').run(access, now, row.id);
          row = byId.get(row.id) as SessionRow | undefined;
          // Ended by someone else while PS-01 was being asked.
          if (!row || row.revoked_at !== null) return null;
        } else if (now - row.checked_at > grace) {
          return null;
        }
      }
      if (now - row.last_seen >= LAST_SEEN_RESOLUTION_MS) db.prepare('UPDATE sessions SET last_seen = ? WHERE id = ?').run(now, row.id);
      return { id: row.id, actor: row.actor, access: row.access as AccessLevel };
    },

    relink(id, token, now = clock()) {
      db.prepare("UPDATE sessions SET link_data = ?, checked_at = ? WHERE id = ? AND link_kind = 'token' AND revoked_at IS NULL").run(
        seal(token, config.secret),
        now,
        id,
      );
    },

    revoke(id, by, now = clock()) {
      revoke(id, by, now);
    },

    revokeActor(actor, by, now = clock()) {
      const sessions = db
        .prepare('UPDATE sessions SET revoked_at = ?, revoked_by = ? WHERE actor = ? AND revoked_at IS NULL AND expires_at >= ?')
        .run(now, by, actor, now).changes;
      return { sessions, keys: others.reduce((n, end) => n + end(actor, by, now), 0) };
    },

    alsoEnd(end) {
      others.push(end);
    },

    live(now = clock()) {
      const rows = db
        .prepare(
          'SELECT actor, access, created_at, last_seen FROM sessions WHERE revoked_at IS NULL AND expires_at >= ? ORDER BY actor, created_at',
        )
        .all(now) as { actor: string; access: AccessLevel; created_at: number; last_seen: number }[];
      return rows.map((r) => ({
        actor: r.actor,
        access: r.access,
        created_at: new Date(r.created_at).toISOString(),
        last_seen: new Date(r.last_seen).toISOString(),
      }));
    },
  };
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

/**
 * Does the shipped login (admin/admin, agent/agent) still open this module?
 * The sign-in screen prints it then, and only then: in production the guard
 * refuses to start on it, so the hint would be a false invitation.
 */
export function usesDefaultCredentials(config: AuthConfig): boolean {
  return config.username === config.password && ['admin', 'agent'].includes(config.password);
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
export function requireAuth(sessions: Sessions, { allowedOrigins = [], policy = accessPolicy }: GateOptions = {}) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    let session: Session | null;
    try {
      session = token ? await sessions.read(token) : null;
    } catch (err) {
      next(err);
      return;
    }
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
      res.locals.sessionId = session.id;
      next();
      return;
    }
    res.status(401).json({ error: 'Authentication required' });
  };
}

/**
 * Sign the current request's session out: the row is revoked, so the cookie
 * is worthless even to someone who copied it, and the browser is told to
 * drop it. Every module's `POST /api/logout` calls this.
 */
export function endSession(sessions: Sessions, res: Response): void {
  const id = res.locals.sessionId as unknown;
  if (typeof id === 'string') sessions.revoke(id, actorOf(res, sessions.config));
  res.setHeader('Set-Cookie', clearedCookie());
}

/**
 * End the session a raw Cookie header names — for `GET /session/logout`,
 * which the shell loads outside the session gate (handoff.ts).
 */
export function revokeCookie(sessions: Sessions, cookieHeader: string | undefined, by: string): void {
  const token = parseCookies(cookieHeader)[COOKIE_NAME];
  const parsed = token ? readToken(sessions.config, token) : null;
  if (parsed) sessions.revoke(parsed.id, by);
}

/**
 * The person's and the manager's controls over sessions here, mounted under
 * /api behind `requireAuth`. Their levels are rules in `server/access.ts`:
 * signing yourself out everywhere is never refused; listing who is signed in
 * and ending someone else's sessions is `manage`.
 *
 * Ending someone's sessions HERE does not stop PS-01 signing them in again —
 * that is what disabling them in PS-01, or taking the grant, is for; with SSO
 * the module notices either within SESSION_REVALIDATE_SECONDS anyway.
 */
export function sessionRoutes(sessions: Sessions): Router {
  const router = Router();
  router.post('/sessions/sign-out-everywhere', (_req, res) => {
    const actor = actorOf(res, sessions.config);
    const ended = sessions.revokeActor(actor, actor);
    res.setHeader('Set-Cookie', clearedCookie());
    res.json({ revoked: ended.sessions, keys_revoked: ended.keys });
  });
  router.get('/sessions', (_req, res) => {
    res.json({ sessions: sessions.live() });
  });
  router.post('/sessions/revoke', (req, res) => {
    const actor = (req.body as { actor?: unknown } | undefined)?.actor;
    if (typeof actor !== 'string' || actor.trim() === '') {
      res.status(422).json({ error: 'Validation failed', details: [{ field: 'actor', message: 'is required' }] });
      return;
    }
    const ended = sessions.revokeActor(actor.trim(), actorOf(res, sessions.config));
    res.json({ revoked: ended.sessions, keys_revoked: ended.keys });
  });
  return router;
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
