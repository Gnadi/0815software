import type { SessionConfig } from './auth.js';
import { parseServiceCallers, type ServiceCaller } from './callers.js';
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
   * resolves an identity WITHOUT any credential. Off unless OAUTH_MOCK=true,
   * and refused outright in production — see `mockIdpFromEnv`.
   */
  allowMockIdp: boolean;
  /** Extra origins a post-login `redirect_uri` may point at. */
  redirectAllowlist: string[];
  /**
   * The MCP addresses PS-01 issues OAuth tokens for (server/authorization.ts),
   * e.g. MOD-18's `MCP_PUBLIC_URL`. Empty: PS-01 is no authorization server.
   */
  oauthResources: string[];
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
   * WORKFLOW_URL: PS-02, told when a person is disabled or erased
   * (`identity.person_left`, server/leavers.ts) so services delete what they
   * keep for them. Null: nothing is recorded, nothing leaves.
   */
  leavers: { url: string; serviceToken: string } | null;
  /**
   * The machines that may call this service (SERVICE_CALLERS,
   * server/callers.ts) — for the one machine route here,
   * `/api/directory/holders`, scope `directory`.
   */
  callers: ServiceCaller[];
  /**
   * The customer's own organization and its first owner (OWNER_ORG,
   * OWNER_EMAIL, OWNER_PASSWORD), created on start while that organization
   * does not exist yet — never touched afterwards. Null when unset.
   */
  firstOwner: FirstOwner | null;
  /**
   * Whether the demo tenants (acme, globex — with passwords printed in every
   * README) are loaded into an empty database. On by default outside
   * production; in production only with DEMO_DATA=true, for a public demo.
   */
  demoData: boolean;
}

export interface FirstOwner {
  org: string;
  orgName: string;
  email: string;
  password: string;
}

/** Shorter than this and a generated stack's password was cut off somewhere. */
export const MIN_OWNER_PASSWORD = 16;

/**
 * All of OWNER_ORG, OWNER_EMAIL and OWNER_PASSWORD, or none: half of them is
 * a typo, and starting without the owner would leave a stack nobody can sign
 * in to — or one whose only accounts are the demo ones.
 */
function firstOwnerFromEnv(env: NodeJS.ProcessEnv): FirstOwner | null {
  const org = env.OWNER_ORG?.trim() ?? '';
  const email = env.OWNER_EMAIL?.trim() ?? '';
  const password = env.OWNER_PASSWORD ?? '';
  const given = [org, email, password].filter((v) => v !== '').length;
  if (given === 0) return null;
  if (given < 3) throw new Error('OWNER_ORG, OWNER_EMAIL and OWNER_PASSWORD go together — set all three or none');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(org)) throw new Error(`OWNER_ORG "${org}" must be a lowercase slug`);
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error(`OWNER_EMAIL "${email}" is not an email address`);
  if (password.length < MIN_OWNER_PASSWORD) throw new Error(`OWNER_PASSWORD must be at least ${MIN_OWNER_PASSWORD} characters`);
  return { org, orgName: env.OWNER_ORG_NAME?.trim() || org, email: email.toLowerCase(), password };
}

function demoDataFromEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = (env.DEMO_DATA ?? '').trim();
  if (raw === '') return env.NODE_ENV !== 'production';
  if (raw === 'true' || raw === 'false') return raw === 'true';
  throw new Error(`DEMO_DATA must be true or false — got ${JSON.stringify(raw)}`);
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
 * Read OAUTH_MOCK: the offline mock IdP, on only when asked for by name.
 *
 * It used to be on whenever NODE_ENV was not `production`, which made the
 * difference between "anyone who can reach the authorize URL becomes a member
 * of any organization" and a closed door one variable that compose files,
 * staging boxes and hand-started containers routinely leave unset. A demo
 * that wants the offline flow says so; nothing else gets it.
 *
 * In production it is not a choice at all: the process refuses to start, as it
 * does on a default secret (`guard.ts`), rather than booting with a door that
 * needs no key.
 */
/**
 * OAUTH_RESOURCES: whitespace- or comma-separated absolute URLs. A token's
 * audience is compared byte for byte, so a value that is not a clean https
 * URL stops the boot instead of quietly never matching.
 */
export function resourcesFromEnv(raw: string | undefined): string[] {
  const list = (raw ?? '').split(/[\s,]+/).filter(Boolean);
  for (const value of list) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`OAUTH_RESOURCES: ${value} is not a URL`);
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.hash || url.search) throw new Error(`OAUTH_RESOURCES: ${value} must be a plain http(s) URL`);
  }
  return [...new Set(list)];
}

export function mockIdpFromEnv(env: NodeJS.ProcessEnv): boolean {
  const on = env.OAUTH_MOCK === 'true';
  if (on && env.NODE_ENV === 'production') {
    throw new Error(
      'refusing to start in production with OAUTH_MOCK=true — the mock IdP signs anyone in without a credential. ' +
        'Configure a real provider (OAUTH_<PROVIDER>_CLIENT_ID/_SECRET) instead.',
    );
  }
  return on;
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
    allowMockIdp: mockIdpFromEnv(env),
    notify: env.NOTIFICATION_URL
      ? // This service's own token towards PS-03 — not one it accepts. Dev default
        // only; the boot guard refuses it in production.
        { url: env.NOTIFICATION_URL, serviceToken: env.PLATFORM_SERVICE_TOKEN ?? 'dev-service-token' }
      : null,
    leavers: env.WORKFLOW_URL ? { url: env.WORKFLOW_URL, serviceToken: env.PLATFORM_SERVICE_TOKEN ?? 'dev-service-token' } : null,
    callers: parseServiceCallers(env.SERVICE_CALLERS, env),
    oauthResources: resourcesFromEnv(env.OAUTH_RESOURCES),
    redirectAllowlist: (env.OAUTH_REDIRECT_ALLOWLIST ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    autoProvisionOrgs: (env.OAUTH_AUTO_PROVISION_ORGS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    firstOwner: firstOwnerFromEnv(env),
    demoData: demoDataFromEnv(env),
  };
}
