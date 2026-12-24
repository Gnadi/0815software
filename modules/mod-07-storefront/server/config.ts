import { DEFAULT_BUSINESS_TIMEZONE, timeZoneProblem } from './business-date.js';
import { peerCallersFromEnv, type PeerTokens } from './peer-callers.js';
import type { AuthConfig } from './auth.js';
import type { PlatformConfig } from './platform.js';

export interface ServerConfig {
  /** ORDER_NOTIFY_RECIPIENTS: who is told of a new shop order. */
  orderNotifyRecipients: string[];
  port: number;
  /** BUSINESS_TIMEZONE: the zone days are read in — order number year, "today" of a refund. */
  businessTimeZone: string;
  databasePath: string;
  auth: AuthConfig;
  platform: PlatformConfig;
  /** PUBLIC_BASE_URL: where customers reach the shop — the way back from the payment page. */
  publicBaseUrl: string;
  /**
   * PEER_TOKEN: what this module presents to OTHER MODULES, its own —
   * summaries, inboxes, transfers, the shell handoff. Not a Platform Service
   * credential: that is PLATFORM_SERVICE_TOKEN, this module's own, which each
   * service grants only what this module calls.
   */
  peerToken?: string;
  /** Who may ask THIS module for something, and for what (PEER_CALLERS). */
  peerCallers?: PeerTokens;
}

/**
 * Read a numeric setting, refusing a value that is not one.
 *
 * The old shape was `Number(raw) || fallback`, and it is silent in the two
 * ways that cost you a deployment. `PORT=808O` — a letter O — is NaN and
 * became the DEFAULT port: the service starts, reports itself healthy, and is
 * unreachable, because the compose port mapping, the reverse proxy and the
 * healthcheck all point at the 8080 nobody is listening on. Nothing in the
 * logs mentions the typo. `SESSION_TTL_HOURS=-1` is a perfectly good number
 * and minted sessions that had already expired, so every login succeeded and
 * every request after it returned 401.
 *
 * A blank value still means "unset" — that is what an uninterpolated compose
 * variable yields, and falling back is the right answer for it. Anything else
 * must parse and be in range, or the process refuses to start while a human is
 * still watching the logs. Same posture as `guard.ts` takes on secrets.
 */
function numberFromEnv(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max} — got ${JSON.stringify(raw)}`);
  }
  return value;
}

/** Refuse a zone Intl does not know: a typo would date everything in UTC, wrong only around midnight. */
function timeZoneFromEnv(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return DEFAULT_BUSINESS_TIMEZONE;
  const problem = timeZoneProblem(raw.trim());
  if (problem !== null) throw new Error(`BUSINESS_TIMEZONE: ${problem}`);
  return raw.trim();
}

/** An origin without a trailing slash; a typo here would strand every paying customer, so it stops the boot. */
function originFromEnv(name: string, raw: string | undefined, fallback: string): string {
  const value = raw?.trim() || fallback;
  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) throw new Error(`${name} must be an http(s) address — got ${JSON.stringify(raw)}`);
  return value.replace(/\/+$/, '');
}

/** Read configuration from the environment, with local-dev defaults. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = numberFromEnv('PORT', env.PORT, 3007, 1, 65535);
  return {
    port,
    businessTimeZone: timeZoneFromEnv(env.BUSINESS_TIMEZONE),
    publicBaseUrl: originFromEnv('PUBLIC_BASE_URL', env.PUBLIC_BASE_URL, `http://localhost:${port}`),
    databasePath: env.DATABASE_PATH ?? './data.db',
    auth: {
      username: env.ADMIN_USERNAME ?? 'admin',
      password: env.ADMIN_PASSWORD ?? 'admin',
      secret: env.SESSION_SECRET ?? 'dev-secret-change-me',
      ttlHours: numberFromEnv('SESSION_TTL_HOURS', env.SESSION_TTL_HOURS, 12, 1, 8760),
      secureCookie: env.COOKIE_SECURE !== undefined ? env.COOKIE_SECURE === 'true' : env.NODE_ENV === 'production',
    },
    // PS-08 Payments — optional; unset means standalone (orders placed unpaid).
    // Who hears of a new shop order, now and at any hour (server/inbox-rules.ts).
    // The shop signs its staff in itself, so they are named here, not looked up.
    orderNotifyRecipients: (env.ORDER_NOTIFY_RECIPIENTS ?? '')
      .split(',')
      .map((r) => r.trim().toLowerCase())
      .filter((r) => r.includes('@')),
    peerToken: env.PEER_TOKEN || undefined,
    peerCallers: peerCallersFromEnv(env),
    platform: {
      paymentsUrl: env.PAYMENTS_URL || undefined,
      // PS-07 — staff writes go on the audit trail; unset means none recorded.
      auditUrl: env.AUDIT_URL || undefined,
      // PS-03, for notifications to people (server/people.ts).
      notificationUrl: env.NOTIFICATION_URL || undefined,
      serviceToken: env.PLATFORM_SERVICE_TOKEN || undefined,
    },
  };
}
