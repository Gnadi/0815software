import type { AuthConfig } from './auth.js';
import { parseServiceCallers } from './callers.js';

export interface ServerConfig {
  port: number;
  databasePath: string;
  auth: AuthConfig;
  /** BROWSER_MAX_SESSIONS: browsers at once; more runs wait (default 2). */
  maxSessions: number;
  /** BROWSER_MAX_MINUTES: the longest a session lives (default 60). */
  maxMinutes: number;
  /** BROWSER_RETENTION_DAYS: how long an ended session's history is kept (default 90). */
  retentionDays: number;
  /** CHROMIUM_PATH: the browser binary; unset, the one Playwright installed. */
  chromiumPath?: string;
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

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    port: numberFromEnv('PORT', env.PORT, 4013, 1, 65535),
    databasePath: env.DATABASE_PATH ?? './data.db',
    auth: {
      username: env.ADMIN_USERNAME ?? 'admin',
      password: env.ADMIN_PASSWORD ?? 'change-me',
      secret: env.SESSION_SECRET ?? 'dev-secret-change-me',
      ttlHours: numberFromEnv('SESSION_TTL_HOURS', env.SESSION_TTL_HOURS, 12, 1, 8760),
      secureCookie: env.COOKIE_SECURE !== undefined ? env.COOKIE_SECURE === 'true' : env.NODE_ENV === 'production',
      // Who may call with a machine token, and for what. Unset = the dev token
      // with every scope, which parseServiceCallers refuses in production.
      callers: parseServiceCallers(env.SERVICE_CALLERS, env),
      identityUrl: env.IDENTITY_URL || undefined,
    },
    maxSessions: numberFromEnv('BROWSER_MAX_SESSIONS', env.BROWSER_MAX_SESSIONS, 2, 1, 20),
    maxMinutes: numberFromEnv('BROWSER_MAX_MINUTES', env.BROWSER_MAX_MINUTES, 60, 5, 480),
    retentionDays: numberFromEnv('BROWSER_RETENTION_DAYS', env.BROWSER_RETENTION_DAYS, 90, 1, 3650),
    chromiumPath: env.CHROMIUM_PATH || undefined,
  };
}
