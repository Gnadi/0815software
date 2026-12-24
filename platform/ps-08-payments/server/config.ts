import type { AuthConfig } from './auth.js';
import { parseServiceCallers } from './callers.js';

export interface ServerConfig {
  port: number;
  databasePath: string;
  auth: AuthConfig;
  /** When set, intents may be confirmed against the real Stripe adapter. */
  stripeSecretKey: string | null;
  /** Where a customer lands after paying when the module named no page of its own. */
  checkoutReturnUrl: string | null;
  /** Master secret inbound webhook keys are derived from, per provider. */
  webhookSecret: string;
  /** A provider's own webhook secret (`WEBHOOK_SECRET_STRIPE` — Stripe's `whsec_…`). */
  webhookSecrets: Record<string, string>;
  /** When > 0, settle mock processing intents on an internal timer (ms). */
  tickIntervalMs: number;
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

/** An address, or null when unset. A typo here would strand every paying customer, so it stops the boot. */
function urlFromEnv(name: string, raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) throw new Error(`${name} must be an http(s) address — got ${JSON.stringify(raw)}`);
  return value;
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
    port: numberFromEnv('PORT', env.PORT, 4008, 1, 65535),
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
    stripeSecretKey: env.STRIPE_SECRET_KEY?.trim() || null,
    checkoutReturnUrl: urlFromEnv('CHECKOUT_RETURN_URL', env.CHECKOUT_RETURN_URL),
    webhookSecret: env.WEBHOOK_SECRET ?? 'dev-webhook-secret',
    webhookSecrets: Object.fromEntries(
      [
        ['stripe', env.WEBHOOK_SECRET_STRIPE],
        ['mock', env.WEBHOOK_SECRET_MOCK],
      ].filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== ''),
    ),
    tickIntervalMs: numberFromEnv('TICK_INTERVAL_MS', env.TICK_INTERVAL_MS, 0, 0, 86400000),
  };
}
