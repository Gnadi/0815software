import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isAccessLevel, type AccessLevel } from '@0815software/platform-clients';
import { sessionCookie, COOKIE_NAME, type SessionLink, type Sessions } from './auth.js';

/**
 * SHELL HANDOFF (copy-in, standalone). How MOD-15 Workspace gets a signed-in
 * view of this module without asking the operator to log in twice.
 *
 * The stance is the same one `sso.ts` takes about PS-01: **this module remains
 * the sole authority over its own sessions.** The shell never mints one, never
 * sees a cookie it did not receive through here, and cannot extend a session's
 * lifetime. All it can do is say "this is who is using me" — and it may only
 * say that because it presents the stack's machine token AND the operator
 * explicitly named it in `SHELL_ORIGIN`.
 *
 * Two ways in, because the shell needs both:
 *
 * - **`POST /api/session/handoff`** mints a single-use ticket and returns the
 *   path that redeems it. The shell puts that path on an iframe's `src`, the
 *   browser lands here, gets this module's own cookie and is redirected to the
 *   embedded view. This is what makes the module usable inside the board.
 * - **`POST /api/session/issue`** returns a session token directly to the
 *   machine caller, which the shell replays as a `Cookie` header when it calls
 *   this module's ordinary session-guarded API on the user's behalf. This is
 *   what lets a button on the board do real work — and it is why the resulting
 *   audit entries and history rows name the person, not a service account.
 *
 * Both are closed unless `SHELL_ORIGIN` is set, so the standalone module has no
 * such surface at all: the routes are never mounted.
 *
 * Four properties the tests pin down:
 *
 * 1. **Domain separation.** Tickets are signed over `handoff.…`, sessions over
 *    `session.…` (`auth.ts`). Neither is a valid input to the other's verifier,
 *    so a leaked ticket is not a session and a stolen session is not a ticket.
 * 2. **The destination is signed, not passed.** The path the browser is sent to
 *    afterwards is inside the ticket. `/session/handoff` therefore takes no
 *    redirect parameter and cannot be turned into an open redirect — the
 *    obvious way to get this wrong.
 * 3. **Single use, 30 seconds.** A ticket is remembered when issued and
 *    forgotten when redeemed, so a replay finds nothing to redeem. A ticket
 *    that reaches a log or a `Referer` header has almost certainly expired
 *    before anyone could read it there.
 * 4. **Bound to this module.** The signing key is this module's own
 *    `SESSION_SECRET`, so a ticket minted by one module in the stack is not
 *    redeemable at another even though both trust the same shell.
 *
 * The shell must also say how much the person may do (`access`, see
 * `access.ts`); it is signed into the ticket like the destination. A shell
 * that says nothing is refused rather than given a default: the default used
 * to be `manage`, so a shell that forgot the field — or predated it — handed
 * out the highest level to everyone it framed. The shell passes the level
 * PS-01 grants the person here, never more than it knows.
 */

/** How long a ticket may be redeemed for. Deliberately short — it is a baton. */
export const TICKET_TTL_MS = 30_000;

/** Minimum gap between prunes of the issued-ticket map. */
const PRUNE_INTERVAL_MS = 60_000;

/**
 * An upper bound on live tickets, so a caller holding the service token cannot
 * grow this process's memory without bound by minting and never redeeming.
 * At a 30-second TTL this is far above any real board's refresh rate.
 */
const MAX_LIVE_TICKETS = 10_000;

/**
 * The path a shell may hand off into — rooted, this module's own space.
 *
 * This is the single most security-sensitive check in the file, because the
 * value ends up in a `Location` header on a response that has ALREADY set a
 * session cookie. A path that escapes the origin here is an open redirect
 * immediately after a login, which is the classic way a session gets handed to
 * somebody else's page.
 *
 * A prefix check alone does not do it, because a URL parser and `startsWith`
 * disagree about what an origin is:
 *
 * - `//host/x` and `https://host/x` are other origins outright.
 * - **`/\host/x` is too.** For http(s) the URL standard reads a backslash as a
 *   forward slash, so the browser resolves this as `//host/x` even though
 *   `startsWith('//')` is false. Any backslash is refused.
 * - **C0 controls are stripped before parsing**, so `/<tab>/host` becomes
 *   `//host` by the time it is resolved — after any check on the raw string.
 * - A bare `x` resolves against wherever the browser happens to be.
 *
 * Identical to `shared/summary.ts:isModulePath`, which guards the same value on
 * the shell's side. If you change one, change both.
 */
export function isRedeemPath(path: unknown): path is string {
  if (typeof path !== 'string') return false;
  if (!path.startsWith('/')) return false;
  if (/[\u0000-\u001F\u007F]/.test(path)) return false;
  if (path.includes('\\')) return false;
  return !path.startsWith('//');
}

/**
 * Constant-time string compare.
 *
 * Defined here rather than imported from `auth.js` on purpose: this file is
 * copy-in and byte-identical across every module that supports the shell, and
 * only two of the fourteen `auth.ts` copies export their own version. Importing
 * one would make this file depend on a detail that varies per module, which is
 * exactly what a copy-in file must not do.
 */
function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * Constant-time compare for the machine token, so every module gets one from
 * this file whether or not its own `auth.ts` exports one.
 */
export function safeServiceTokenEqual(a: string, b: string): boolean {
  return safeCompare(a, b);
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(`handoff.${payload}`).digest('hex');
}

export interface IssuedTicket {
  /** Path on THIS module that redeems the ticket, query string included. */
  redeem_path: string;
  /** ISO timestamp after which the ticket is refused. */
  expires_at: string;
}

export interface IssuedSession {
  /** The cookie this module authenticates with, for a machine caller to replay. */
  cookie_name: string;
  token: string;
  expires_at: string;
}

export type RedeemResult =
  | { ok: true; cookie: string; location: string }
  | { ok: false; reason: 'malformed' | 'expired' | 'unknown' };

export interface Handoff {
  /** Mint a single-use ticket for `actor`, landing on `path` once redeemed. */
  issue(actor: string, path: string, now: number, access: AccessLevel): IssuedTicket;
  /** Mint a session token for `actor` for a machine caller to replay. */
  issueSession(actor: string, now: number, access: AccessLevel): IssuedSession;
  /** Redeem a ticket. Never throws — a bad ticket is a verdict, not an error. */
  redeem(ticket: unknown, now?: number): RedeemResult;
  /** Live ticket count. Exposed for tests and for the prune assertions. */
  liveTickets(): number;
}

export function createHandoff(sessions: Sessions): Handoff {
  const auth = sessions.config;
  /**
   * A shell's sessions are tied to PS-01 by the person's email: this module
   * never sees a PS-01 token for them, so it asks PS-01's directory whether
   * the person still holds a level here (`auth.ts: SessionLink`). Standalone
   * — no PS-01 check — the link is not kept.
   */
  const linkFor = (actor: string): SessionLink => ({ kind: 'directory', email: actor });
  /** nonce -> expiry. Presence is what makes a ticket redeemable exactly once. */
  const issued = new Map<string, number>();
  let prunedAt = -Infinity;

  const prune = (now: number, force = false): void => {
    if (!force && now - prunedAt < PRUNE_INTERVAL_MS) return;
    prunedAt = now;
    for (const [nonce, expiry] of issued) if (expiry <= now) issued.delete(nonce);
  };

  return {
    issue(actor: string, path: string, now: number, access: AccessLevel): IssuedTicket {
      if (actor === '') throw new Error('handoff actor must not be empty');
      if (!isRedeemPath(path)) throw new Error(`handoff path must be module-relative — got ${JSON.stringify(path)}`);

      prune(now);
      if (issued.size >= MAX_LIVE_TICKETS) {
        // Prune unconditionally before refusing: at this size the map is
        // almost certainly full of tickets nobody redeemed rather than of
        // tickets in flight.
        prune(now, true);
        if (issued.size >= MAX_LIVE_TICKETS) throw new Error('too many unredeemed handoff tickets');
      }

      const expiry = now + TICKET_TTL_MS;
      const nonce = randomBytes(16).toString('base64url');
      const payload = [
        String(expiry),
        Buffer.from(actor, 'utf8').toString('base64url'),
        Buffer.from(path, 'utf8').toString('base64url'),
        access,
        nonce,
      ].join('.');
      issued.set(nonce, expiry);

      return {
        redeem_path: `/session/handoff?ticket=${encodeURIComponent(`${payload}.${sign(payload, auth.secret)}`)}`,
        expires_at: new Date(expiry).toISOString(),
      };
    },

    issueSession(actor: string, now: number, access: AccessLevel): IssuedSession {
      if (actor === '') throw new Error('handoff actor must not be empty');
      return {
        cookie_name: COOKIE_NAME,
        token: sessions.create(actor, access, linkFor(actor), now),
        expires_at: new Date(now + auth.ttlHours * 3600_000).toISOString(),
      };
    },

    redeem(ticket: unknown, now = Date.now()): RedeemResult {
      if (typeof ticket !== 'string') return { ok: false, reason: 'malformed' };
      const parts = ticket.split('.');
      if (parts.length !== 6) return { ok: false, reason: 'malformed' };
      const [expiry, actorPart, pathPart, access, nonce, mac] = parts as [string, string, string, string, string, string];
      if (!/^\d+$/.test(expiry)) return { ok: false, reason: 'malformed' };

      const payload = `${expiry}.${actorPart}.${pathPart}.${access}.${nonce}`;
      // Signature first: an unsigned ticket must not be able to probe which
      // nonces this process has issued through a difference in the answer.
      if (!safeCompare(mac, sign(payload, auth.secret))) return { ok: false, reason: 'malformed' };
      if (Number(expiry) <= now) {
        issued.delete(nonce);
        return { ok: false, reason: 'expired' };
      }
      // Deleting IS the single-use check: a second redemption finds nothing.
      if (!issued.delete(nonce)) return { ok: false, reason: 'unknown' };

      const actor = Buffer.from(actorPart, 'base64url').toString('utf8');
      const path = Buffer.from(pathPart, 'base64url').toString('utf8');
      if (actor === '' || !isRedeemPath(path) || !isAccessLevel(access)) return { ok: false, reason: 'malformed' };

      prune(now);
      return { ok: true, cookie: sessionCookie(auth, sessions.create(actor, access, linkFor(actor), now)), location: path };
    },

    liveTickets(): number {
      return issued.size;
    },
  };
}

/**
 * The level a shell asked for: the level itself when valid, null — a 422 —
 * for anything else, a missing one included. Refusing rather than defaulting
 * is the point: a typo, or a shell that never sent the field, must not
 * quietly hand over a level nobody granted.
 */
export function requestedAccess(value: unknown): AccessLevel | null {
  return isAccessLevel(value) ? value : null;
}

/**
 * SIGNING OUT FROM THE SHELL — `GET /session/logout`, mounted next to the
 * handoff routes and only when a shell is named.
 *
 * A shell signs a person into each module it frames, and its own "sign out"
 * cannot reach those sessions: each is a cookie on another origin. So the
 * shell loads this route in a hidden frame of every module it can embed, and
 * the module ends its own session — the same authority that started it.
 *
 * - **Only from the stack.** The browser's `Sec-Fetch-Site` must say the
 *   request came from this origin or a sibling on the same site (the shell is
 *   one). A cross-site page cannot sign people out of here, nor wipe what is
 *   waiting on their device; an older browser that sends no such header gets
 *   nothing done either — the session then ends at its own expiry.
 * - **The session, and what the module kept in this browser.** The session
 *   is revoked and its cookie cleared, and `Clear-Site-Data: "storage"` removes this origin's local
 *   storage, IndexedDB and service worker caches — what an offline app keeps
 *   of the last person on a shared phone. Deliberately not `"cookies"`, which
 *   the specification extends to the whole registrable domain: that would
 *   sign people out of everything else on the company's domain too.
 * - **No redirect, no parameters.** Nothing in the request decides what
 *   happens, so the route cannot be turned into anything else.
 */
export interface SignOutResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const SIGNED_OUT_PAGE =
  '<!doctype html><meta charset="utf-8"><title>Signed out</title><p style="font:14px system-ui;color:#888">Signed out.</p>';

export function signOutResponse(fetchSite: unknown, clearedSessionCookie: string, endSession: () => void = () => {}): SignOutResponse {
  const fromStack = fetchSite === 'same-origin' || fetchSite === 'same-site';
  if (!fromStack) {
    return { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, body: 'Signing out is asked by the shell of this stack' };
  }
  // The session row is revoked, not only the cookie cleared: a copy of the
  // cookie made before is worth nothing afterwards (auth.ts: revokeCookie).
  endSession();
  return {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': clearedSessionCookie,
      'Clear-Site-Data': '"storage"',
    },
    body: SIGNED_OUT_PAGE,
  };
}
