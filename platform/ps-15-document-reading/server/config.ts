import type { AuthConfig } from './auth.js';
import { parseServiceCallers } from './callers.js';

export interface ServerConfig {
  port: number;
  databasePath: string;
  auth: AuthConfig;
  /**
   * AI_URL: PS-04 AI Platform, asked for what only a model reads — a scan, or
   * a text the caller wants read by a class or a vendor. Unset, no model is
   * ever asked: e-invoices and labelled text are read, scans are refused.
   */
  aiUrl: string | null;
  /** PLATFORM_SERVICE_TOKEN: this service's own token at PS-04 (scope `extract`). */
  aiToken: string | null;
  /**
   * AI_TIMEOUT_SECONDS: how long to wait on PS-04 (default 120). A model on
   * this server loading from disk takes minutes before its first word;
   * provision.mjs sets 660 there, just above PS-04's own 600.
   */
  aiTimeoutMs: number;
  /** READINGS_RETENTION_DAYS: how long the record of what was read is kept (default 365). */
  retentionDays: number;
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

function urlFromEnv(name: string, raw: string | undefined, fallback: string): string {
  const value = raw === undefined || raw.trim() === '' ? fallback : raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a URL like http://ai:4004 — got ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${name} must be http or https`);
  return value.replace(/\/+$/, '');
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

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    port: numberFromEnv('PORT', env.PORT, 4015, 1, 65535),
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
    aiUrl: env.AI_URL && env.AI_URL.trim() !== '' ? urlFromEnv('AI_URL', env.AI_URL, '') : null,
    aiToken: env.PLATFORM_SERVICE_TOKEN || null,
    aiTimeoutMs: numberFromEnv('AI_TIMEOUT_SECONDS', env.AI_TIMEOUT_SECONDS, 120, 5, 3600) * 1000,
    retentionDays: numberFromEnv('READINGS_RETENTION_DAYS', env.READINGS_RETENTION_DAYS, 365, 1, 3650),
  };
}
