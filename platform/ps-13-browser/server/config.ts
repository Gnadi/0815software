import type { AuthConfig } from './auth.js';
import { parseServiceCallers } from './callers.js';
import { normalizeOrigin } from './sites.js';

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
  /**
   * BROWSER_PREVIEW_ORIGINS: preview addresses inside the network a check
   * agent may open (comma-separated origins). Unset, none — whatever an
   * approval names. Never list the stack's own services.
   */
  previewOrigins: string[];
  /** CHROMIUM_PATH: the browser binary; unset, the one Playwright installed. */
  chromiumPath?: string;
  /** The container is Chromium's sandbox; its own cannot start there. */
  containerIsSandbox: boolean;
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

/** A list of exact origins; one that is not refuses the start rather than opening something else. */
function originsFromEnv(name: string, raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  return raw.split(',').map((part) => {
    const origin = normalizeOrigin(part);
    if (!origin || part.trim().replace(/\/$/, '').toLowerCase() !== origin) throw new Error(`${name}: ${JSON.stringify(part.trim())} is not an origin like http://preview.firma.intern:3000`);
    return origin;
  });
}

/**
 * IDENTITY_ORG beside IDENTITY_URL: the organization whose administrators may
 * run this service. PS-01 can hold several, and each has its own owner.
 */
function identityOrgFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  if (env.IDENTITY_URL && !env.IDENTITY_ORG) {
    throw new Error('IDENTITY_ORG is required with IDENTITY_URL: the PS-01 organization whose administrators may run this service');
  }
  return env.IDENTITY_ORG || undefined;
}

/** A typo must not switch the sandbox off, nor leave it on where it cannot start. */
function sandboxFromEnv(raw: string | undefined): boolean {
  if (!raw || raw === 'chromium') return false;
  if (raw === 'container') return true;
  throw new Error(`BROWSER_SANDBOX must be "chromium" or "container", got ${JSON.stringify(raw)}`);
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
      identityOrg: identityOrgFromEnv(env),
    },
    maxSessions: numberFromEnv('BROWSER_MAX_SESSIONS', env.BROWSER_MAX_SESSIONS, 2, 1, 20),
    maxMinutes: numberFromEnv('BROWSER_MAX_MINUTES', env.BROWSER_MAX_MINUTES, 60, 5, 480),
    retentionDays: numberFromEnv('BROWSER_RETENTION_DAYS', env.BROWSER_RETENTION_DAYS, 90, 1, 3650),
    previewOrigins: originsFromEnv('BROWSER_PREVIEW_ORIGINS', env.BROWSER_PREVIEW_ORIGINS),
    chromiumPath: env.CHROMIUM_PATH || undefined,
    containerIsSandbox: sandboxFromEnv(env.BROWSER_SANDBOX),
  };
}
