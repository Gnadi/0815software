import { totalmem } from 'node:os';
import type { AuthConfig } from './auth.js';
import { parseServiceCallers } from './callers.js';
import { catalogEntry, CATALOG } from './catalog.js';

export interface ServerConfig {
  port: number;
  databasePath: string;
  auth: AuthConfig;
  /** ENGINE_URL: the inference engine (Ollama) only PS-14 talks to. */
  engineUrl: string;
  /** ENGINE_TIMEOUT_SECONDS: the longest one answer may take on this hardware (default 600). */
  engineTimeoutMs: number;
  /** LOCAL_MODEL: the catalogue id loaded at start and offered first; unset, none. */
  defaultModel: string | null;
  /**
   * LOCAL_MODELS_MEMORY_MB: the memory the engine has — its container's
   * limit in a stack, which provision.mjs writes from the same number.
   * Unset (development), this machine's total.
   */
  memoryMb: number;
  /**
   * LOCAL_MODELS_GPU: the deployment passed a GPU into the engine's
   * container. Reported, not detected: the engine's own figure claimed VRAM
   * on a server that has no GPU.
   */
  gpu: boolean;
  /** LOCAL_MODELS_AUTO_INSTALL: download LOCAL_MODEL at start when it is missing. */
  autoInstall: boolean;
  /** LOCAL_MODELS_KEEP_ALIVE_MINUTES: how long a model stays loaded after its last call (default 30). */
  keepAliveMinutes: number;
  /** LOCAL_MODELS_PARALLEL: answers computed at once (default 1 — a CPU does one well, not two at half speed). */
  parallel: number;
  /** LOCAL_MODELS_MAX_WAITING: calls that may wait in all (default 32); more are refused with 429. */
  maxWaiting: number;
  /** LOCAL_MODELS_MAX_WAITING_PER_CALLER: calls one module may have waiting (default 8). */
  maxWaitingPerCaller: number;
  /** LOCAL_MODELS_RETENTION_DAYS: how long the call log is kept (default 90). */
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

function booleanFromEnv(name: string, raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === '') return false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`${name} must be true or false — got ${JSON.stringify(raw)}`);
}

/** A model nobody measured is not loaded by a typo: an id outside the catalogue refuses the start. */
function modelFromEnv(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return null;
  const entry = catalogEntry(raw.trim());
  if (!entry) throw new Error(`LOCAL_MODEL must be one of ${CATALOG.map((e) => e.id).join(', ')} — got ${JSON.stringify(raw)}`);
  return entry.id;
}

function urlFromEnv(name: string, raw: string | undefined, fallback: string): string {
  const value = raw === undefined || raw.trim() === '' ? fallback : raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a URL like http://engine:11434 — got ${JSON.stringify(raw)}`);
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
    port: numberFromEnv('PORT', env.PORT, 4014, 1, 65535),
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
    engineUrl: urlFromEnv('ENGINE_URL', env.ENGINE_URL, 'http://127.0.0.1:11434'),
    engineTimeoutMs: numberFromEnv('ENGINE_TIMEOUT_SECONDS', env.ENGINE_TIMEOUT_SECONDS, 600, 10, 7200) * 1000,
    defaultModel: modelFromEnv(env.LOCAL_MODEL),
    memoryMb: numberFromEnv('LOCAL_MODELS_MEMORY_MB', env.LOCAL_MODELS_MEMORY_MB, Math.floor(totalmem() / 1048576), 512, 4_194_304),
    gpu: booleanFromEnv('LOCAL_MODELS_GPU', env.LOCAL_MODELS_GPU),
    autoInstall: booleanFromEnv('LOCAL_MODELS_AUTO_INSTALL', env.LOCAL_MODELS_AUTO_INSTALL),
    keepAliveMinutes: numberFromEnv('LOCAL_MODELS_KEEP_ALIVE_MINUTES', env.LOCAL_MODELS_KEEP_ALIVE_MINUTES, 30, 0, 10080),
    parallel: numberFromEnv('LOCAL_MODELS_PARALLEL', env.LOCAL_MODELS_PARALLEL, 1, 1, 8),
    maxWaiting: numberFromEnv('LOCAL_MODELS_MAX_WAITING', env.LOCAL_MODELS_MAX_WAITING, 32, 1, 1000),
    maxWaitingPerCaller: numberFromEnv('LOCAL_MODELS_MAX_WAITING_PER_CALLER', env.LOCAL_MODELS_MAX_WAITING_PER_CALLER, 8, 1, 1000),
    retentionDays: numberFromEnv('LOCAL_MODELS_RETENTION_DAYS', env.LOCAL_MODELS_RETENTION_DAYS, 90, 1, 3650),
  };
}
