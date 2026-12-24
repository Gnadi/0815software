import { peerCallersFromEnv, type PeerTokens } from './peer-callers.js';
import type { AuthConfig } from './auth.js';
import { DEFAULT_BUSINESS_TIMEZONE, timeZoneProblem } from './business-date.js';
import { shellOriginsFromEnv } from './hardening.js';
import type { PlatformConfig } from './platform.js';
import type { SsoConfig } from './sso.js';

export interface ServerConfig {
  port: number;
  databasePath: string;
  /**
   * The MOD-15 Workspace origin allowed to embed this module and to sign users
   * into it. Unset — the default, and every standalone install — turns off
   * framing and the handoff routes alike. A comma-separated LIST, because a
   * stack may run more than one shell. Parsed by `shellOriginsFromEnv`, which
   * refuses a malformed value rather than dropping it.
   */
  shellOrigins: string[];
  /**
   * The IANA zone business dates are days in (server/business-date.ts):
   * entry dates, the current week and month. BUSINESS_TIMEZONE, Europe/Berlin
   * when unset — only until the time zone is saved in Settings (timer.ts).
   */
  businessTimeZone: string;
  auth: AuthConfig;
  platform: PlatformConfig;
  /**
   * PEER_TOKEN: what this module presents to OTHER MODULES, its own —
   * summaries, inboxes, transfers, the shell handoff. Not a Platform Service
   * credential: that is PLATFORM_SERVICE_TOKEN, this module's own, which each
   * service grants only what this module calls.
   */
  peerToken?: string;
  /** Who may ask THIS module for something, and for what (PEER_CALLERS). */
  peerCallers?: PeerTokens;
  sso: SsoConfig;
  /**
   * MCP_ALLOWED: the operator's brake on the MCP server (server/mcp.ts).
   * Default true — the admin then decides in the screen; false forbids
   * switching it on at all.
   */
  mcpAllowed: boolean;
  /** How often the reminder tick looks for what is due (server/reminders.ts). */
  reminderTickSeconds: number;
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

/**
 * Read the business time zone, refusing one Intl does not know: a typo such as
 * "Europe/Berlinn" would otherwise date everything in UTC, and the day is off
 * only around midnight, where nobody looks.
 */
function timeZoneFromEnv(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return DEFAULT_BUSINESS_TIMEZONE;
  const problem = timeZoneProblem(raw.trim());
  if (problem !== null) throw new Error(`BUSINESS_TIMEZONE: ${problem}`);
  return raw.trim();
}

/**
 * Read a true/false setting, refusing anything else — `MCP_ALLOWED=no` must
 * not quietly mean "allowed" (or "forbidden"); blank means unset.
 */
function booleanFromEnv(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`${name} must be true or false — got ${JSON.stringify(raw)}`);
}

/** Read configuration from the environment, with local-dev defaults. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    port: numberFromEnv('PORT', env.PORT, 3011, 1, 65535),
    reminderTickSeconds: numberFromEnv('REMINDER_TICK_SECONDS', env.REMINDER_TICK_SECONDS, 300, 30, 86400),
    databasePath: env.DATABASE_PATH ?? './data.db',
    shellOrigins: shellOriginsFromEnv(env.SHELL_ORIGIN),
    businessTimeZone: timeZoneFromEnv(env.BUSINESS_TIMEZONE),
    auth: {
      username: env.ADMIN_USERNAME ?? 'admin',
      password: env.ADMIN_PASSWORD ?? 'admin',
      secret: env.SESSION_SECRET ?? 'dev-secret-change-me',
      ttlHours: numberFromEnv('SESSION_TTL_HOURS', env.SESSION_TTL_HOURS, 12, 1, 8760),
      // With SSO: how often a session is asked about again at PS-01, and how
      // long it outlives a PS-01 that does not answer (auth.ts: openSessions).
      revalidateSeconds: numberFromEnv('SESSION_REVALIDATE_SECONDS', env.SESSION_REVALIDATE_SECONDS, 60, 5, 3600),
      revalidateGraceSeconds: numberFromEnv('SESSION_REVALIDATE_GRACE_SECONDS', env.SESSION_REVALIDATE_GRACE_SECONDS, 900, 0, 86400),
      secureCookie: env.COOKIE_SECURE !== undefined ? env.COOKIE_SECURE === 'true' : env.NODE_ENV === 'production',
    },
    sso: {
      identityUrl: env.IDENTITY_URL || undefined,
      identityOrg: env.IDENTITY_ORG || undefined,
      identityPermission: env.IDENTITY_PERMISSION || undefined,
    },
    peerToken: env.PEER_TOKEN || undefined,
    peerCallers: peerCallersFromEnv(env),
    mcpAllowed: booleanFromEnv('MCP_ALLOWED', env.MCP_ALLOWED, true),
    platform: {
      auditUrl: env.AUDIT_URL || undefined,
      // PS-03 Notification Hub — when set, the reminders switched on in
      // Settings (last week not submitted, a timer left running) are sent.
      notificationUrl: env.NOTIFICATION_URL || undefined,
      // MOD-13 Offers — when set, an accepted offer can be planned as a project
      // to book time against. Unset, this module has no notion of offers and
      // the import route says so rather than failing obscurely.
      offersUrl: env.OFFERS_URL || undefined,
      serviceToken: env.PLATFORM_SERVICE_TOKEN || undefined,
      peerToken: env.PEER_TOKEN || undefined,
    },
  };
}
