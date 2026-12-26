import type Database from 'better-sqlite3';
import { nowIso } from './auth.js';

/**
 * Per-account login backoff.
 *
 * The per-IP rate limiter in `hardening.ts` bounds how fast ONE source can
 * try. It does nothing about the attack that matters here: a password spray
 * spread over many addresses, each of them well under the limit, all aimed at
 * the same account. What has to get expensive is guessing at that account.
 *
 * So every attempt against a given (organization, email) pays a delay that
 * grows once the failures pass a threshold. Nobody is ever locked out — a
 * lockout would hand anyone who knows an email address a way to keep its owner
 * out — the attempts simply stop being cheap. A correct password clears the
 * record, so a legitimate user waits once and is then back to normal.
 *
 * The key is the SUBMITTED organization and email, whether or not either
 * exists — except from an address the person has signed in from before: those
 * attempts are counted apart (server/app.ts `laneOf`), so a stranger's guesses
 * never slow the owner at their own desk. Throttling only real accounts would make the response time reveal
 * which addresses are real — the same leak `DUMMY_PASSWORD_HASH` exists to
 * close on the hashing side.
 */

export interface ThrottleConfig {
  /** Failures tolerated before any delay applies. */
  threshold: number;
  /** Delay for the first throttled attempt; doubles per failure after it. */
  baseMs: number;
  /** Ceiling for the delay. */
  maxMs: number;
  /** Failures older than this are forgotten. */
  windowMs: number;
}

export const DEFAULT_THROTTLE: ThrottleConfig = {
  threshold: 5,
  baseMs: 1_000,
  maxMs: 30_000,
  windowMs: 15 * 60_000,
};

export function throttleConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ThrottleConfig {
  const num = (raw: string | undefined, fallback: number): number => {
    const value = Number(raw);
    return raw !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  return {
    threshold: num(env.LOGIN_THROTTLE_THRESHOLD, DEFAULT_THROTTLE.threshold),
    baseMs: num(env.LOGIN_THROTTLE_BASE_MS, DEFAULT_THROTTLE.baseMs),
    maxMs: num(env.LOGIN_THROTTLE_MAX_MS, DEFAULT_THROTTLE.maxMs),
    windowMs: num(env.LOGIN_THROTTLE_WINDOW_MS, DEFAULT_THROTTLE.windowMs),
  };
}

/** Sleep for the computed delay. Injectable so tests never actually wait. */
export type Sleep = (ms: number) => Promise<void>;

export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function keyOf(orgSlug: string, email: string): string {
  return `${orgSlug.toLowerCase()}\n${email.toLowerCase()}`;
}

interface ThrottleRow {
  fails: number;
  updated_at: string;
}

/** Failures recorded for an account within the window; stale rows read as 0. */
export function failureCount(
  db: Database.Database,
  orgSlug: string,
  email: string,
  config: ThrottleConfig,
  now: number,
): number {
  const row = db.prepare('SELECT fails, updated_at FROM login_throttle WHERE key = ?').get(keyOf(orgSlug, email)) as
    | ThrottleRow
    | undefined;
  if (!row) return 0;
  if (now - Date.parse(row.updated_at) > config.windowMs) return 0;
  return row.fails;
}

/** How long this attempt has to wait, given the failures already on record. */
export function delayFor(fails: number, config: ThrottleConfig): number {
  if (fails < config.threshold || config.baseMs <= 0) return 0;
  const doublings = fails - config.threshold;
  // 2 ** 30 ms is already a month; the cap applies long before that, and the
  // clamp keeps the shift away from Infinity on an absurd counter.
  const raw = config.baseMs * 2 ** Math.min(doublings, 30);
  return Math.min(config.maxMs, raw);
}

/** Record a failed attempt; a stale record restarts rather than accumulating. */
export function recordFailure(
  db: Database.Database,
  orgSlug: string,
  email: string,
  config: ThrottleConfig,
  now: number,
): void {
  const key = keyOf(orgSlug, email);
  const fails = failureCount(db, orgSlug, email, config, now) + 1;
  db.prepare(
    `INSERT INTO login_throttle (key, fails, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET fails = excluded.fails, updated_at = excluded.updated_at`,
  ).run(key, fails, nowIso(now));
}

/** Forget an account's failures — what a correct password earns. */
export function clearFailures(db: Database.Database, orgSlug: string, email: string): void {
  db.prepare('DELETE FROM login_throttle WHERE key = ?').run(keyOf(orgSlug, email));
}

// ── What the backoff alone does not stop ────────────────────────────────
//
// The delay above is paid per request, not per account: a guesser who fires
// fifty attempts at once has all fifty sleep side by side and all fifty judged
// against the same failure count. And once someone HAS the password, the six
// digits are a million-way guess that the backoff only slows down. So, beside
// the backoff:
//
//  - one attempt in flight per account and source address, five addresses in
//    all; one more is 429 at once;
//  - a half-way MFA ticket dies after `perTicket` wrong codes — the attacker
//    must start again with the password (or the provider) to get another;
//  - `perAccount` wrong codes inside `windowMs` lock the second factor of that
//    account with 429 + Retry-After. This one IS a lockout, which the backoff
//    deliberately is not — but only someone who already passed the first
//    factor can trigger it, so it cannot be used to keep an owner out by
//    knowing their email address alone, and it is what makes a stolen
//    password insufficient rather than merely slow.
//
// Kept in memory: a restart forgives these counters, which is no gift to an
// attacker (they cannot restart the service) and spares a migration for state
// that lives minutes. The persistent backoff above still applies after one.

export interface SecondFactorLimits {
  /** Wrong codes one MFA ticket survives. */
  perTicket: number;
  /** Wrong codes per account within the window before its second factor locks. */
  perAccount: number;
  windowMs: number;
}

export const DEFAULT_SECOND_FACTOR_LIMITS: SecondFactorLimits = {
  perTicket: 5,
  perAccount: 10,
  windowMs: 15 * 60_000,
};

/** Addresses that may try one account at the same time; each pays the full wait. */
const MAX_SOURCES = 5;

export class AttemptGuard {
  private readonly inFlight = new Map<string, Set<string>>();
  private readonly tickets = new Map<string, { fails: number; expiresAt: number }>();
  private readonly accounts = new Map<string, { fails: number; since: number }>();

  constructor(private readonly limits: SecondFactorLimits = DEFAULT_SECOND_FACTOR_LIMITS) {}

  /**
   * Claim one of the account's slots: one per source address, a handful in
   * all. Null when this source is already trying, or the account is full.
   * Call the release in `finally`.
   *
   * It was one slot per account, held through the whole wait — so a stranger
   * who kept a wrong password waiting there turned the owner away with 429,
   * right password or not. `lane` (server/app.ts `laneOf`) goes further for
   * an address the person signed in from before: that one shares neither
   * slots nor wait with anybody else.
   */
  enter(orgSlug: string, lane: string, source: string): (() => void) | null {
    const key = keyOf(orgSlug, lane);
    const sources = this.inFlight.get(key) ?? new Set<string>();
    if (sources.has(source) || sources.size >= MAX_SOURCES) return null;
    sources.add(source);
    this.inFlight.set(key, sources);
    return () => {
      sources.delete(source);
      if (sources.size === 0) this.inFlight.delete(key);
    };
  }

  /** Milliseconds the account's second factor stays locked; 0 when it is not. */
  lockedFor(orgSlug: string, email: string, now: number): number {
    const entry = this.accounts.get(keyOf(orgSlug, email));
    if (!entry || entry.fails < this.limits.perAccount) return 0;
    return Math.max(0, entry.since + this.limits.windowMs - now);
  }

  /** Has this ticket used up its wrong codes? */
  ticketSpent(ticket: unknown): boolean {
    if (typeof ticket !== 'string') return false;
    const entry = this.tickets.get(ticket);
    return entry !== undefined && entry.fails >= this.limits.perTicket;
  }

  recordSecondFactorFailure(
    orgSlug: string,
    email: string,
    ticket: { value: string; expiresAt: number } | null,
    now: number,
  ): void {
    const key = keyOf(orgSlug, email);
    const entry = this.accounts.get(key);
    if (!entry || now - entry.since > this.limits.windowMs) this.accounts.set(key, { fails: 1, since: now });
    else entry.fails += 1;
    if (ticket) {
      for (const [t, e] of this.tickets) if (e.expiresAt < now) this.tickets.delete(t);
      const t = this.tickets.get(ticket.value) ?? { fails: 0, expiresAt: ticket.expiresAt };
      t.fails += 1;
      this.tickets.set(ticket.value, t);
    }
  }

  /** The code held: the account's count starts over. A spent ticket stays spent. */
  clearSecondFactor(orgSlug: string, email: string): void {
    this.accounts.delete(keyOf(orgSlug, email));
  }
}

/** Drop records past the window so the table tracks live attempts only. */
export function pruneThrottle(db: Database.Database, config: ThrottleConfig, now: number): number {
  return db.prepare('DELETE FROM login_throttle WHERE updated_at < ?').run(nowIso(now - config.windowMs)).changes;
}
