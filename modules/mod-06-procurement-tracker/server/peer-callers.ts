import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Which other module may ask this one for what (copy-in).
 *
 * In a provisioned stack each module calls with a token of its own, and this
 * module holds only the SHA-256 of the callers it may expect, each with what
 * it may ask for. A module that is broken into — the public shop first of all —
 * therefore opens nothing: it holds its own token, which nobody here lets sign
 * people in, and hashes, which are no use to present.
 *
 *   PEER_CALLERS="mod-15-workspace:<sha256>:read,session mod-04-invoice-billing:<sha256>:transfer"
 *
 * - `read`: the summary and what waits for one person — shells, MOD-18
 * - `session`: a session under somebody's name — the shells alone
 * - `transfer`: handing records over — the modules on either side of it
 *
 * Without PEER_CALLERS the one PEER_TOKEN is accepted for all of it: two
 * modules wired up by hand, on one machine.
 */
export const PEER_SCOPES = ['read', 'transfer', 'session'] as const;
export type PeerScope = (typeof PEER_SCOPES)[number];

export interface PeerCaller {
  id: string;
  sha256: string;
  scopes: readonly PeerScope[];
}
/** The callers with their scopes, or one token that may ask for everything, or nobody. */
export type PeerTokens = string | readonly PeerCaller[] | undefined;

const isScope = (s: string): s is PeerScope => (PEER_SCOPES as readonly string[]).includes(s);

/** Malformed is fatal at start-up: an entry skipped in silence is a caller locked out in silence. */
export function peerCallersFromEnv(env: NodeJS.ProcessEnv): PeerTokens {
  if (env.PEER_CALLERS === undefined) return env.PEER_TOKEN || undefined;
  return env.PEER_CALLERS.split(/\s+/)
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [id = '', sha256 = '', scopes = '', ...rest] = entry.split(':');
      const wanted = scopes.split(',').filter((s) => s !== '');
      if (rest.length > 0 || !/^[a-z0-9][a-z0-9-]*$/.test(id) || !/^[0-9a-f]{64}$/.test(sha256) || wanted.length === 0) {
        throw new Error(`PEER_CALLERS: "${id.slice(0, 40)}…" is not <caller>:<sha256 of its token>:<scopes>`);
      }
      const unknown = wanted.find((s) => !isScope(s));
      if (unknown !== undefined) throw new Error(`PEER_CALLERS: caller "${id}" has the unknown scope "${unknown}" (${PEER_SCOPES.join(', ')})`);
      return { id, sha256, scopes: wanted.filter(isScope) };
    });
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/** May whoever sent this X-Service-Token ask for `scope`? */
export function peerMay(tokens: PeerTokens, provided: unknown, scope: PeerScope): boolean {
  if (tokens === undefined || typeof provided !== 'string' || provided === '') return false;
  const given = digest(provided);
  // Digests of equal length, so the comparison gives neither content nor length away.
  if (typeof tokens === 'string') return tokens !== '' && timingSafeEqual(given, digest(tokens));
  return tokens.some((c) => timingSafeEqual(given, Buffer.from(c.sha256, 'hex')) && c.scopes.includes(scope));
}
