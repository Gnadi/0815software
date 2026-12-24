import { peerCallersFromEnv, type PeerTokens } from './peer-callers.js';
import type { HelpdeskAuthConfig } from './tokens.js';
import type { AttachmentLimits } from './attachments.js';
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
  auth: HelpdeskAuthConfig;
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
  attachments: AttachmentLimits;
  /** Where requesters reach this module: the status and rating links in mails. */
  publicBaseUrl: string;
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
 * Read a true/false setting, refusing anything else — `MCP_ALLOWED=no` must
 * not quietly mean "allowed" (or "forbidden"); blank means unset.
 */
function booleanFromEnv(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`${name} must be true or false — got ${JSON.stringify(raw)}`);
}

/**
 * Read runtime configuration from the environment, with local-dev
 * defaults. The status workflow and the SLA policy are deliberately NOT
 * environment variables — they are declarative code config, in exactly
 * one file each: see ./status-config.ts and ./sla-config.ts.
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = numberFromEnv('PORT', env.PORT, 3012, 1, 65535);
  return {
    port,
    publicBaseUrl: env.PUBLIC_BASE_URL || `http://localhost:${port}`,
    attachments: {
      maxBytes: numberFromEnv('ATTACHMENT_MAX_BYTES', env.ATTACHMENT_MAX_BYTES, 10 * 1024 * 1024, 1024, 50 * 1024 * 1024),
      perMessage: numberFromEnv('ATTACHMENTS_PER_MESSAGE', env.ATTACHMENTS_PER_MESSAGE, 5, 1, 20),
    },
    databasePath: env.DATABASE_PATH ?? './data.db',
    shellOrigins: shellOriginsFromEnv(env.SHELL_ORIGIN),
    auth: {
      username: env.ADMIN_USERNAME ?? 'agent',
      password: env.ADMIN_PASSWORD ?? 'agent',
      secret: env.SESSION_SECRET ?? 'dev-secret-change-me',
      ttlHours: numberFromEnv('SESSION_TTL_HOURS', env.SESSION_TTL_HOURS, 12, 1, 8760),
      // With SSO: how often a session is asked about again at PS-01, and how
      // long it outlives a PS-01 that does not answer (auth.ts: openSessions).
      revalidateSeconds: numberFromEnv('SESSION_REVALIDATE_SECONDS', env.SESSION_REVALIDATE_SECONDS, 60, 5, 3600),
      revalidateGraceSeconds: numberFromEnv('SESSION_REVALIDATE_GRACE_SECONDS', env.SESSION_REVALIDATE_GRACE_SECONDS, 900, 0, 86400),
      secureCookie: env.COOKIE_SECURE !== undefined ? env.COOKIE_SECURE === 'true' : env.NODE_ENV === 'production',
      intakeSecret: env.INTAKE_SECRET ?? 'dev-intake-secret',
    },
    // Platform Services — all optional; unset means standalone (no calls out).
    sso: {
      identityUrl: env.IDENTITY_URL || undefined,
      identityOrg: env.IDENTITY_ORG || undefined,
      identityPermission: env.IDENTITY_PERMISSION || undefined,
    },
    peerToken: env.PEER_TOKEN || undefined,
    peerCallers: peerCallersFromEnv(env),
    mcpAllowed: booleanFromEnv('MCP_ALLOWED', env.MCP_ALLOWED, true),
    platform: {
      notificationUrl: env.NOTIFICATION_URL || undefined,
      auditUrl: env.AUDIT_URL || undefined,
      aiUrl: env.AI_URL || undefined,
      filesUrl: env.FILES_URL || undefined,
      integrationUrl: env.INTEGRATION_URL || undefined,
      serviceToken: env.PLATFORM_SERVICE_TOKEN || undefined,
      ackChannel: env.NOTIFICATION_ACK_CHANNEL || undefined,
    },
  };
}
