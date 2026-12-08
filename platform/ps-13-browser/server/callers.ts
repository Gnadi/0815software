import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Who may call this service with a machine token, and for what.
 *
 * There used to be ONE token per stack, handed to every module — the
 * internet-facing portal and shop included — and every service accepted it
 * for everything it offers machines: a compromised shop could submit payment
 * orders, rewrite the seller's IBAN, or file audit events under any name. Now
 * each caller (a module, the ticker, another service) holds a token of its
 * own, and this service is told which tokens it accepts and what each may do:
 *
 *   SERVICE_CALLERS="mod-04-invoice-billing:<token>:orders,banks mod-07-storefront:<token>:intents"
 *
 * Entries are separated by whitespace; within one, the caller id, its token
 * and its comma-separated scopes are separated by the first two colons (a
 * scope may contain colons of its own, e.g. `objects:invoices`). A service
 * never names a module itself: the grants are configuration, generated from
 * modules/registry.json by deploy/provision.mjs.
 *
 * This file is identical in every Platform Service
 * (deploy/test/service-callers.test.ts holds them to that).
 */

/** The token every service accepts when SERVICE_CALLERS is unset — local development only. */
export const DEV_SERVICE_TOKEN = 'dev-service-token';
/** What the dev default may do: everything, which is exactly why production refuses it. */
export const ANY_SCOPE = '*';
/** Shorter than this is a password someone typed, not a generated secret. */
const MIN_PRODUCTION_TOKEN = 32;

export interface ServiceCaller {
  /** Caller id as configured: `mod-04-invoice-billing`, `ps-01-identity`, `ticker`. */
  readonly id: string;
  /**
   * The name this service records for the caller — `module:<id>` for a module,
   * `service:<id>` for another service, `stack:<id>` for stack plumbing. It
   * stands beside any `actor` the caller forwards, so a record says both which
   * person a module acted for and which module it was.
   */
  readonly principal: string;
  readonly scopes: ReadonlySet<string>;
  /** SHA-256 of the token. The token itself is not kept. */
  readonly digest: Buffer;
}

function digestOf(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

function principalOf(id: string): string {
  if (id.startsWith('mod-')) return `module:${id}`;
  if (id.startsWith('ps-')) return `service:${id}`;
  return `stack:${id}`;
}

/** One caller, for tests and dev tooling. */
export function serviceCaller(id: string, token: string, scopes: readonly string[]): ServiceCaller {
  return { id, principal: principalOf(id), scopes: new Set(scopes), digest: digestOf(token) };
}

/**
 * Parse SERVICE_CALLERS. Unset means local development — the one dev token,
 * allowed everything — except in production, where unset means NO machine
 * may call (closed, and index.ts says so at boot). Anything malformed THROWS:
 * a typo in this list must stop the boot, not quietly lock a module out (or,
 * worse, let one in).
 */
export function parseServiceCallers(raw: string | undefined, env: NodeJS.ProcessEnv = process.env): ServiceCaller[] {
  const production = env.NODE_ENV === 'production';
  if (raw === undefined) {
    if (production) return [];
    raw = `dev:${DEV_SERVICE_TOKEN}:${ANY_SCOPE}`;
  }
  const callers: ServiceCaller[] = [];
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  for (const entry of raw.split(/\s+/).filter(Boolean)) {
    const first = entry.indexOf(':');
    const second = first < 0 ? -1 : entry.indexOf(':', first + 1);
    if (second < 0) throw new Error(`SERVICE_CALLERS: "${entry.slice(0, 40)}…" is not <caller>:<token>:<scopes>`);
    const id = entry.slice(0, first);
    const token = entry.slice(first + 1, second);
    const scopes = entry.slice(second + 1).split(',').filter(Boolean);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`SERVICE_CALLERS: caller id "${id}" must be a lowercase slug`);
    if (token === '') throw new Error(`SERVICE_CALLERS: caller "${id}" has an empty token`);
    if (scopes.length === 0) throw new Error(`SERVICE_CALLERS: caller "${id}" is granted no scope`);
    for (const scope of scopes) {
      if (scope !== ANY_SCOPE && !/^[a-z][a-z0-9:._-]*$/.test(scope)) {
        throw new Error(`SERVICE_CALLERS: caller "${id}" has a malformed scope "${scope}"`);
      }
    }
    if (seenIds.has(id)) throw new Error(`SERVICE_CALLERS: caller "${id}" is listed twice`);
    // Two callers on one token would make the recorded principal a guess.
    if (seenTokens.has(token)) throw new Error(`SERVICE_CALLERS: caller "${id}" shares its token with another caller`);
    if (production) {
      if (token === DEV_SERVICE_TOKEN) throw new Error(`SERVICE_CALLERS: caller "${id}" uses the shipped dev token in production`);
      if (token.length < MIN_PRODUCTION_TOKEN) {
        throw new Error(`SERVICE_CALLERS: caller "${id}" has a token shorter than ${MIN_PRODUCTION_TOKEN} characters`);
      }
      if (scopes.includes(ANY_SCOPE)) throw new Error(`SERVICE_CALLERS: caller "${id}" is granted every scope ("*") in production`);
    }
    seenIds.add(id);
    seenTokens.add(token);
    callers.push(serviceCaller(id, token, scopes));
  }
  return callers;
}

/**
 * The caller presenting `provided`, or null. Compares SHA-256 digests in
 * constant time against EVERY configured caller, so neither the token's
 * length nor its position in the list shows in the timing.
 */
export function identifyCaller(callers: readonly ServiceCaller[], provided: unknown): ServiceCaller | null {
  if (typeof provided !== 'string' || provided === '') return null;
  const digest = digestOf(provided);
  let found: ServiceCaller | null = null;
  for (const caller of callers) {
    if (timingSafeEqual(digest, caller.digest) && found === null) found = caller;
  }
  return found;
}

export function callerMay(caller: ServiceCaller, scope: string): boolean {
  return caller.scopes.has(scope) || caller.scopes.has(ANY_SCOPE);
}

export type Admission =
  | { ok: true; caller: ServiceCaller }
  | { ok: false; status: 401 | 403; error: string };

/**
 * Admit a machine call for `scope`: 401 when the token is missing or nobody's,
 * 403 when it is a known caller asking for something it was not granted.
 */
export function admit(callers: readonly ServiceCaller[], provided: unknown, scope: string): Admission {
  const caller = identifyCaller(callers, provided);
  if (!caller) return { ok: false, status: 401, error: 'Service token required' };
  if (!callerMay(caller, scope)) return { ok: false, status: 403, error: `This service token is not granted "${scope}"` };
  return { ok: true, caller };
}
