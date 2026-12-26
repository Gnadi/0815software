import { peerCallersFromEnv, type PeerTokens } from './peer-callers.js';
import type { AuthConfig } from './auth.js';
import { shellOriginsFromEnv } from './hardening.js';
import type { PlatformConfig } from './platform.js';
import type { SsoConfig } from './sso.js';
import { MODULE_LABELS } from '../shared/module-labels.js';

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
  /** MCP_ALLOWED: the operator's brake on the MCP server (server/mcp.ts); default true. */
  mcpAllowed: boolean;
  /**
   * AI_URL: PS-04, where the admin approved the company's models. Unset, the
   * agents run on the demo model only — labelled as such, never a fallback.
   */
  aiUrl?: string;
  /**
   * AI_TIMEOUT_SECONDS: how long one model call through PS-04 may take
   * (default 180). A local model on CPU cores needs longer than a cloud one;
   * set it above PS-04's PROVIDER_TIMEOUT_SECONDS, so PS-04's reason arrives
   * rather than this side giving up first.
   */
  aiTimeoutSeconds: number;
  /** AGENT_TICK_SECONDS: how often the clock looks for due runs (default 30). */
  tickSeconds: number;
  /** RUN_RETENTION_DAYS: after this, a run's steps lose their content; kept reports stay (default 90). */
  retentionDays: number;
  /** AGENT_MAX_PARALLEL_RUNS: runs at once; the rest wait in the queue (default 10). */
  maxParallelRuns: number;
  /**
   * The modules whose MCP servers agents may use, by their internal URLs
   * (`INVENTORY_URL` …). Each still needs its server switched on by the admin
   * in that module, and PS-01 to delegate (server/connectors.ts).
   */
  modules: { slug: string; label: string; url: string }[];
  /**
   * MCP_PUBLIC_URL: the stack's one MCP address as AI apps reach it
   * (server/stack.ts), e.g. https://agents.example.com/mcp/stack. PS-01
   * issues tokens for exactly this value (its OAUTH_RESOURCES), so it must
   * match byte for byte. Unset: the address answers 404.
   */
  mcpPublicUrl?: string;
  /** IDENTITY_PUBLIC_URL: PS-01 as a browser reaches it — the sign-in an AI app sends people to. */
  identityPublicUrl?: string;
  /**
   * INTEGRATION_URL: PS-05, the connector gateway (server/external.ts). Unset:
   * agents use the 0815 modules only, and the connectors screen says why.
   */
  integrationUrl?: string;
  /**
   * WORKFLOW_URL: PS-02, which delivers module events to agents waiting for
   * them (server/events.ts). Needs WORKFLOW_CALLBACK_URL — this module's own
   * `/hooks/ps-02` as PS-02 reaches it, inside the stack. Either unset: no
   * agent is started by an event, and the form does not offer it.
   */
  workflowUrl?: string;
  workflowCallbackUrl?: string;
  /**
   * BROWSER_URL: PS-13, whose browser the browser connector drives — the
   * screen where the run's person watches, signs in and says yes
   * (server/screens.ts). Unset: the screen says why, and a run waiting for
   * its person can only be answered once it is set.
   */
  browserUrl?: string;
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

/** A true/false setting; anything else refuses to start. Blank means unset. */
function booleanFromEnv(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`${name} must be true or false — got ${JSON.stringify(raw)}`);
}

/** Every module slug an action may start with — a connector never takes one of these names. */
export const MODULE_SLUGS = [
  'inventory-management',
  'invoice-billing',
  'employee-directory',
  'procurement-tracker',
  'reporting-suite',
  'crm-lite',
  'time-tracking',
  'support-tickets',
  'offers',
  'subsidies-funds',
  'orders-delivery',
  'ai-agents',
] as const;

/**
 * Named literally, one line each: the registry drift test reads a module's
 * env surface by matching each `env` read. A URL that is not one refuses to start.
 */
function moduleLinks(env: NodeJS.ProcessEnv): { slug: string; label: string; url: string }[] {
  const all = [
    { slug: 'inventory-management', label: MODULE_LABELS['inventory-management'], raw: env.INVENTORY_URL, name: 'INVENTORY_URL' },
    { slug: 'invoice-billing', label: MODULE_LABELS['invoice-billing'], raw: env.INVOICING_URL, name: 'INVOICING_URL' },
    { slug: 'crm-lite', label: MODULE_LABELS['crm-lite'], raw: env.CRM_URL, name: 'CRM_URL' },
    { slug: 'time-tracking', label: MODULE_LABELS['time-tracking'], raw: env.TIME_URL, name: 'TIME_URL' },
    { slug: 'support-tickets', label: MODULE_LABELS['support-tickets'], raw: env.SUPPORT_URL, name: 'SUPPORT_URL' },
    { slug: 'offers', label: MODULE_LABELS.offers, raw: env.OFFERS_URL, name: 'OFFERS_URL' },
    { slug: 'employee-directory', label: MODULE_LABELS['employee-directory'], raw: env.DIRECTORY_URL, name: 'DIRECTORY_URL' },
    { slug: 'procurement-tracker', label: MODULE_LABELS['procurement-tracker'], raw: env.PROCUREMENT_URL, name: 'PROCUREMENT_URL' },
    { slug: 'reporting-suite', label: MODULE_LABELS['reporting-suite'], raw: env.REPORTING_URL, name: 'REPORTING_URL' },
    { slug: 'subsidies-funds', label: MODULE_LABELS['subsidies-funds'], raw: env.SUBSIDIES_URL, name: 'SUBSIDIES_URL' },
    { slug: 'orders-delivery', label: MODULE_LABELS['orders-delivery'], raw: env.ORDERS_URL, name: 'ORDERS_URL' },
  ];
  return all
    .filter((m) => m.raw !== undefined && m.raw.trim() !== '')
    .map((m) => {
      let url: URL;
      try {
        url = new URL(m.raw!.trim());
      } catch {
        throw new Error(`${m.name} must be an absolute URL — got ${JSON.stringify(m.raw)}`);
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${m.name} must be http or https`);
      return { slug: m.slug, label: m.label, url: url.toString().replace(/\/$/, '') };
    });
}

/** An absolute http(s) URL without query or fragment, or nothing; anything else refuses to start. */
function publicUrl(name: string, raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${name} must be an absolute URL — got ${JSON.stringify(raw)}`);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.search || url.hash) throw new Error(`${name} must be a plain http or https URL`);
  return raw.trim();
}

/** Read configuration from the environment, with local-dev defaults. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    port: numberFromEnv('PORT', env.PORT, 3018, 1, 65535),
    databasePath: env.DATABASE_PATH ?? './data.db',
    shellOrigins: shellOriginsFromEnv(env.SHELL_ORIGIN),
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
    aiUrl: env.AI_URL || undefined,
    aiTimeoutSeconds: numberFromEnv('AI_TIMEOUT_SECONDS', env.AI_TIMEOUT_SECONDS, 180, 10, 7200),
    tickSeconds: numberFromEnv('AGENT_TICK_SECONDS', env.AGENT_TICK_SECONDS, 30, 5, 3600),
    retentionDays: numberFromEnv('RUN_RETENTION_DAYS', env.RUN_RETENTION_DAYS, 90, 1, 3650),
    maxParallelRuns: numberFromEnv('AGENT_MAX_PARALLEL_RUNS', env.AGENT_MAX_PARALLEL_RUNS, 10, 1, 50),
    modules: moduleLinks(env),
    mcpPublicUrl: publicUrl('MCP_PUBLIC_URL', env.MCP_PUBLIC_URL),
    identityPublicUrl: publicUrl('IDENTITY_PUBLIC_URL', env.IDENTITY_PUBLIC_URL),
    integrationUrl: publicUrl('INTEGRATION_URL', env.INTEGRATION_URL),
    workflowUrl: publicUrl('WORKFLOW_URL', env.WORKFLOW_URL),
    browserUrl: publicUrl('BROWSER_URL', env.BROWSER_URL),
    workflowCallbackUrl: publicUrl('WORKFLOW_CALLBACK_URL', env.WORKFLOW_CALLBACK_URL),
    platform: {
      auditUrl: env.AUDIT_URL || undefined,
      // PS-03, for notifications to people (server/people.ts).
      notificationUrl: env.NOTIFICATION_URL || undefined,
      serviceToken: env.PLATFORM_SERVICE_TOKEN || undefined,
    },
  };
}
