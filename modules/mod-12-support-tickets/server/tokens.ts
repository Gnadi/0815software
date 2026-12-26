import { createHmac } from 'node:crypto';
import { safeEqual, type AuthConfig } from './auth.js';

/**
 * The helpdesk's own secrets beyond the staff session — kept out of `auth.ts`,
 * which is a copy-in.
 */

/** The staff session's settings, plus the shared secret email intake presents. */
export interface HelpdeskAuthConfig extends AuthConfig {
  /** Shared secret required in the X-Intake-Secret header on email intake. */
  intakeSecret: string;
}

export const INTAKE_HEADER = 'x-intake-secret';

// ── Public ticket lookup token ─────────────────────────────────────────
// A ticket ref (TKT-2026-0001) is guessable; the lookup token is not. It
// is a stateless HMAC of the ref under the same server secret — no per-
// ticket secret is stored — in a domain of its own (`ticket:`), so it is
// never also a valid session or handoff MAC (deploy/test/mac-domains.test.ts).
// A wrong or missing token is indistinguishable from "no such ticket": the
// caller always gets a 404.

export function lookupToken(config: AuthConfig, ref: string): string {
  return createHmac('sha256', config.secret).update(`ticket:${ref}`).digest('hex');
}

export function verifyLookupToken(config: AuthConfig, ref: string, token: unknown): boolean {
  return typeof token === 'string' && safeEqual(token, lookupToken(config, ref));
}

// ── Mail of somebody who was erased ────────────────────────────────────
// A Message-ID names the sender's domain and is all but unique to them, so an
// erasure does not leave it. Yet the message may come again — the mailbox was
// not told in time that we have it — and must not bring the person back as a
// new ticket. A keyed hash serves that one purpose and says nothing else.

export function seenMailKey(config: AuthConfig, dedupeKey: string): string {
  return `erased:${createHmac('sha256', config.secret).update(`mail-seen:${dedupeKey}`).digest('hex')}`;
}

// ── Email intake shared secret ─────────────────────────────────────────

export function checkIntakeSecret(config: HelpdeskAuthConfig, provided: unknown): 'ok' | 'missing' | 'bad' {
  if (typeof provided !== 'string' || provided.length === 0) return 'missing';
  return safeEqual(provided, config.intakeSecret) ? 'ok' : 'bad';
}
