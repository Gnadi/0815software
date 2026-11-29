import type { SessionConfig } from './auth.js';
import { throttleConfigFromEnv, type ThrottleConfig } from './throttle.js';
import { oauthConfigFromEnv, type OAuthConfig } from './oauth.js';

export interface ServerConfig {
  port: number;
  databasePath: string;
  session: SessionConfig;
  oauth: OAuthConfig;
  /** Public base URL of this service, used to build OAuth redirect URIs. */
  selfBaseUrl: string;
  /** Per-account login backoff — the brake on password spraying. */
  throttle: ThrottleConfig;
  /**
   * Whether an unconfigured provider may use the offline mock IdP, which
   * resolves an identity WITHOUT any credential. Development only: off in
   * production unless the operator sets OAUTH_ALLOW_MOCK=true deliberately.
   */
  allowMockIdp: boolean;
  /** Extra origins a post-login `redirect_uri` may point at. */
  redirectAllowlist: string[];
  /**
   * Organizations (by slug) where a verified provider identity with no
   * account yet is created as `member` on first sign-in. Empty by default:
   * `org_slug` is caller-chosen, so anything else lets any provider account
   * join any organization. See `linkUser`.
   */
  autoProvisionOrgs: string[];
  /**
   * PS-03, for security events to the person (server/security-notify.ts).
   * Null when NOTIFICATION_URL is unset: nothing leaves this service.
   */
  notify: { url: string; serviceToken: string } | null;
  /**
   * The stack's machine token: presented to PS-03, and accepted on the one
   * machine route here (`/api/directory/holders`). Default is dev-only; the
   * boot guard refuses it in production.
   */
  serviceToken: string;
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

/** Read configuration from the environment, with local-dev defaults. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = numberFromEnv('PORT', env.PORT, 4001, 1, 65535);
  return {
    port,
    databasePath: env.DATABASE_PATH ?? './data.db',
    session: {
      secret: env.SESSION_SECRET ?? 'dev-secret-change-me',
      ttlHours: numberFromEnv('SESSION_TTL_HOURS', env.SESSION_TTL_HOURS, 12, 1, 8760),
      secureCookie: env.COOKIE_SECURE !== undefined ? env.COOKIE_SECURE === 'true' : env.NODE_ENV === 'production',
    },
    oauth: oauthConfigFromEnv(env),
    throttle: throttleConfigFromEnv(env),
    selfBaseUrl: env.SELF_BASE_URL ?? `http://localhost:${port}`,
    allowMockIdp:
      env.OAUTH_ALLOW_MOCK !== undefined ? env.OAUTH_ALLOW_MOCK === 'true' : env.NODE_ENV !== 'production',
    notify: env.NOTIFICATION_URL
      ? { url: env.NOTIFICATION_URL, serviceToken: env.SERVICE_TOKEN ?? 'dev-service-token' }
      : null,
    serviceToken: env.SERVICE_TOKEN ?? 'dev-service-token',
    redirectAllowlist: (env.OAUTH_REDIRECT_ALLOWLIST ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    autoProvisionOrgs: (env.OAUTH_AUTO_PROVISION_ORGS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
