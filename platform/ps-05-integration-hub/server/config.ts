import type { AuthConfig } from './auth.js';
import { parseServiceCallers } from './callers.js';
import { egressPolicyFromEnv, type EgressPolicy } from './egress.js';
import { loadKey } from './crypto.js';
import { oauthConfigFromEnv, type OAuthConfig } from './oauth.js';
import { REGISTRY } from './provider-registry.js';
import type { ImapLimits } from './imap.js';

export interface ServerConfig {
  /** Which outbound targets the proxy and OAuth exchange may call. */
  egress: EgressPolicy;
  port: number;
  databasePath: string;
  auth: AuthConfig;
  /** 32-byte AES key for credential encryption (validated at load). */
  encryptionKey: Buffer;
  webhookSecret: string;
  /**
   * A provider's own webhook secret, from `WEBHOOK_SECRET_<PROVIDER>` — what
   * Stripe and Shopify issue. A provider without one verifies with a key
   * derived from `webhookSecret` under its name (`webhooks.ts`).
   */
  webhookSecrets: Record<string, string>;
  oauth: OAuthConfig;
  /** Public base URL used to build OAuth redirect URIs. */
  selfBaseUrl: string;
  /** When > 0, run due sync jobs on an internal timer (ms). */
  tickIntervalMs: number;
  /** Mailbox (IMAP) connections: how long to wait, and how much one fetch may carry. */
  mailLimits: ImapLimits;
  /** Where a connector sign-in may send the browser back to: the stack's own module origins. */
  gatewayReturnOrigins: string[];
  /**
   * BROWSER_URL: PS-13, which runs the browser connector's sessions, called
   * with this service's own PLATFORM_SERVICE_TOKEN (scope `sessions`). Null:
   * a browser connector can be approved but not run.
   */
  browser: { url: string; token: string } | null;
}

/** `GATEWAY_RETURN_ORIGINS="https://agents.example.com https://…"` — each an origin, nothing more. */
export function originsFromEnv(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  return raw
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((entry) => {
      let url: URL;
      try {
        url = new URL(entry);
      } catch {
        throw new Error(`GATEWAY_RETURN_ORIGINS: ${JSON.stringify(entry)} is not a URL`);
      }
      if (url.origin !== entry.replace(/\/$/, '') || (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1')) {
        throw new Error(`GATEWAY_RETURN_ORIGINS: ${JSON.stringify(entry)} must be an https origin, without a path`);
      }
      return url.origin;
    });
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
  const port = numberFromEnv('PORT', env.PORT, 4005, 1, 65535);
  return {
    port,
    egress: egressPolicyFromEnv(env),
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
    // Fail fast if the key is malformed.
    encryptionKey: loadKey(env.INTEGRATION_ENCRYPTION_KEY ?? '0'.repeat(64)),
    webhookSecret: env.WEBHOOK_SECRET ?? 'dev-webhook-secret',
    webhookSecrets: Object.fromEntries(
      REGISTRY.flatMap((p) => {
        const value = env[`WEBHOOK_SECRET_${p.key.toUpperCase()}`];
        return value !== undefined && value.trim() !== '' ? [[p.key, value]] : [];
      }),
    ),
    oauth: oauthConfigFromEnv(env, REGISTRY.map((p) => p.key)),
    selfBaseUrl: env.SELF_BASE_URL ?? `http://localhost:${port}`,
    tickIntervalMs: numberFromEnv('TICK_INTERVAL_MS', env.TICK_INTERVAL_MS, 0, 0, 86400000),
    gatewayReturnOrigins: originsFromEnv(env.GATEWAY_RETURN_ORIGINS),
    browser: env.BROWSER_URL ? { url: env.BROWSER_URL, token: env.PLATFORM_SERVICE_TOKEN ?? 'dev-service-token' } : null,
    mailLimits: {
      timeoutMs: numberFromEnv('MAIL_TIMEOUT_SECONDS', env.MAIL_TIMEOUT_SECONDS, 30, 5, 300) * 1000,
      maxMessageBytes: numberFromEnv('MAIL_MAX_MESSAGE_BYTES', env.MAIL_MAX_MESSAGE_BYTES, 10 * 1024 * 1024, 64 * 1024, 50 * 1024 * 1024),
      maxFetchBytes: numberFromEnv('MAIL_MAX_FETCH_BYTES', env.MAIL_MAX_FETCH_BYTES, 25 * 1024 * 1024, 1024 * 1024, 100 * 1024 * 1024),
    },
  };
}
