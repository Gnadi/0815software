import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { fill, msg } from '../shared/i18n.js';
import { egressFetch } from './egress.js';
import { userPermissions, type OrgRow, type UserRow } from './identity.js';
import type { Permission } from '../shared/types.js';

/**
 * PS-01 as an OAuth 2.1 authorization server for the stack's MCP address
 * (docs/MCP-SERVER-PLAN.md § 6, phase M2).
 *
 * An AI app (Claude, ChatGPT…) a person connects to "our company software"
 * is sent here; the person signs in with their own account, sees which app
 * asks and for which address, and agrees. The app gets a token for exactly
 * that address (RFC 8707 `resource`, checked again on every use): the MCP
 * server accepts only tokens issued FOR it, so a token can never be passed
 * on to another service (the MCP spec's "no token passthrough").
 *
 * - **Authorization code with PKCE** (S256 only), public clients — an app
 *   holds no secret of ours.
 * - **Client ID Metadata Documents**: the client id is an https URL whose
 *   JSON names the app and its redirect URIs. Nothing to register, and a
 *   redirect URI the document does not list is refused before anything is
 *   redirected anywhere.
 * - **Grants**: one per person, app and address — "Meine KI-Apps" lists them
 *   and "Trennen" revokes one, which ends its tokens at once.
 * - **Tokens** are `oat.<id>.<secret>` (1 hour) and `ort.<id>.<secret>`
 *   (refresh, 30 days, rotated on every use; a rotated one presented again
 *   means it was stolen, and the whole grant ends). Only HMACs are stored, in
 *   domains of their own (`oauth-access.`, `oauth-refresh.`, `oauth-code.`).
 * - **What a token is worth** is asked here on every use, like a delegation:
 *   the person's permissions NOW. Losing a role, or leaving, ends it.
 */

export const ACCESS_TOKEN_FORMAT = /^oat\.([a-f0-9]{24})\.([A-Za-z0-9_-]{43})$/;
const REFRESH_TOKEN_FORMAT = /^ort\.([a-f0-9]{24})\.([A-Za-z0-9_-]{43})$/;
/** Reading what the person may read. Writing waits for drafts a person confirms (phase M3). */
export const OAUTH_SCOPE = 'mcp:read';
export const CODE_TTL_MS = 60_000;
export const ACCESS_TTL_MS = 3_600_000;
export const REFRESH_TTL_MS = 30 * 86_400_000;
/** How long the consent page may sit open before agreeing needs a fresh start. */
export const REQUEST_TTL_MS = 10 * 60_000;
const CLIENT_CACHE_MS = 3_600_000;
const MAX_CLIENT_DOCUMENT = 5_000;

export class OAuthError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 422 | 502,
    /** RFC 6749 error code, `invalid_grant` etc. */
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function authorizationSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_grants (
      id            TEXT    PRIMARY KEY,
      org_id        INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_id     TEXT    NOT NULL,
      client_name   TEXT    NOT NULL,
      resource      TEXT    NOT NULL,
      scope         TEXT    NOT NULL,
      created_at    TEXT    NOT NULL,
      last_used_at  TEXT,
      revoked_at    TEXT,
      revoked_by    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_grants_user ON oauth_grants(user_id);
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash     TEXT    PRIMARY KEY,
      grant_id      TEXT    NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
      challenge     TEXT    NOT NULL,
      redirect_uri  TEXT    NOT NULL,
      expires_at    INTEGER NOT NULL,
      used_at       INTEGER
    );
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      id            TEXT    PRIMARY KEY,
      grant_id      TEXT    NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
      kind          TEXT    NOT NULL CHECK (kind IN ('access', 'refresh')),
      mac           TEXT    NOT NULL,
      expires_at    INTEGER NOT NULL,
      rotated_at    INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_tokens_grant ON oauth_tokens(grant_id);
  `);
}

// ── Clients: Client ID Metadata Documents ────────────────────────────────

export interface OAuthClient {
  client_id: string;
  client_name: string;
  /** The host the client id lives on — what the consent page names, since a name is self-chosen. */
  host: string;
  redirect_uris: string[];
}

export type ClientFetch = (url: string, init: { headers: Record<string, string>; redirect: 'error'; signal: AbortSignal; maxBytes: number }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A client id is an https URL with a path, on a named host. No IP literals
 * and no loopback: PS-01 fetches it, and must not be made to fetch its own
 * neighbours. (`allowLoopback` is for tests and local development only.)
 */
export function clientIdProblem(clientId: string, allowLoopback = false): string | null {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return 'client_id must be a URL (Client ID Metadata Document)';
  }
  const loopback = LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !(allowLoopback && loopback && url.protocol === 'http:')) return 'client_id must be an https URL';
  if (url.pathname === '/' || url.username || url.password || url.hash) return 'client_id must be an https URL with a path and nothing else';
  if (!allowLoopback && (loopback || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname.startsWith('['))) return 'client_id must name a host, not an address';
  return null;
}

/** A redirect target an app may name: https, or http to this very computer (a desktop app). */
export function redirectUriProblem(uri: string): string | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return 'is not a URL';
  }
  if (url.hash) return 'must not carry a fragment';
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return null;
  return 'must be https (or http to localhost)';
}

/**
 * How the real one is fetched. Anyone on the internet can name a URL here
 * without signing in, so the answer is read as untrusted as it gets: no
 * redirect, no address of our own network — checked on the connection, not on
 * the name — and never more than `maxBytes`, as they come. The built-in
 * `fetch` unpacks gzip before anyone can count: a few kilobytes on the wire
 * became gigabytes in memory.
 */
export function pinnedClientFetch(fetchOut = egressFetch({ mode: 'block', allowHosts: new Set() })): ClientFetch {
  return async (url, init) => {
    const res = await fetchOut(url, { method: 'GET', headers: { ...init.headers, 'accept-encoding': 'identity' }, signal: init.signal, maxBytes: init.maxBytes });
    if (res.status >= 300 && res.status < 400) throw new Error('the address redirects elsewhere');
    if ((res.headers.get('content-encoding') ?? 'identity') !== 'identity') throw new Error('the answer is compressed');
    return res;
  };
}

export function createClientResolver(fetchImpl: ClientFetch, opts: { allowLoopback?: boolean; now?: () => number } = {}) {
  const cache = new Map<string, { at: number; client: OAuthClient }>();
  const now = opts.now ?? Date.now;
  return async (clientId: string): Promise<OAuthClient> => {
    const problem = clientIdProblem(clientId, opts.allowLoopback);
    if (problem) throw new OAuthError(400, 'invalid_client', problem);
    const hit = cache.get(clientId);
    if (hit && now() - hit.at < CLIENT_CACHE_MS) return hit.client;
    let text: string;
    try {
      const response = await fetchImpl(clientId, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5_000), maxBytes: MAX_CLIENT_DOCUMENT });
      if (!response.ok) throw new Error(`answered ${response.status}`);
      text = await response.text();
    } catch (err) {
      throw new OAuthError(400, 'invalid_client', `The app's metadata could not be read: ${(err as Error).message}`);
    }
    if (text.length > MAX_CLIENT_DOCUMENT) throw new OAuthError(400, 'invalid_client', "The app's metadata document is too large");
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new OAuthError(400, 'invalid_client', "The app's metadata is not JSON");
    }
    // The document must name itself: a URL serving someone else's metadata is not that client.
    if (doc.client_id !== clientId) throw new OAuthError(400, 'invalid_client', "The app's metadata names a different client_id");
    const uris = doc.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u) => typeof u === 'string' && redirectUriProblem(u) === null)) {
      throw new OAuthError(400, 'invalid_client', "The app's metadata lists no usable redirect_uris");
    }
    const host = new URL(clientId).host;
    const name = typeof doc.client_name === 'string' && doc.client_name.trim() !== '' ? doc.client_name.trim().slice(0, 80) : host;
    const client: OAuthClient = { client_id: clientId, client_name: name, host, redirect_uris: uris as string[] };
    cache.set(clientId, { at: now(), client });
    return client;
  };
}

// ── The request, from the app to the consent page and back ───────────────

export interface AuthorizeRequest {
  client_id: string;
  client_name: string;
  client_host: string;
  redirect_uri: string;
  code_challenge: string;
  state: string | null;
  resource: string;
  scope: string;
}

/** Where a bad request goes: shown here (bad client or redirect; in English, the page translates it), or back to the app with an error code. */
export type AuthorizeVerdict =
  | { ok: true; request: AuthorizeRequest }
  | { ok: false; show: string }
  | { ok: false; redirect: string };

export function errorRedirect(redirectUri: string, issuer: string, code: string, description: string, state: string | null): string {
  const url = new URL(redirectUri);
  url.searchParams.set('error', code);
  url.searchParams.set('error_description', description);
  if (state !== null) url.searchParams.set('state', state);
  url.searchParams.set('iss', issuer);
  return url.toString();
}

export async function checkAuthorizeRequest(
  query: Record<string, unknown>,
  ctx: { resolveClient: (id: string) => Promise<OAuthClient>; resources: readonly string[]; issuer: string },
): Promise<AuthorizeVerdict> {
  const one = (name: string): string | null => (typeof query[name] === 'string' ? (query[name] as string) : null);
  const clientId = one('client_id');
  const redirectUri = one('redirect_uri');
  if (!clientId) return { ok: false, show: msg('The app did not say which one it is (client_id is missing).') };
  let client: OAuthClient;
  try {
    client = await ctx.resolveClient(clientId);
  } catch (err) {
    return { ok: false, show: fill(msg('The app cannot be checked: {reason}'), { reason: (err as Error).message }) };
  }
  // Exact match against the app's own list, before anything is sent anywhere:
  // an open redirect here would hand the code to whoever wrote the link.
  if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
    return { ok: false, show: msg('The return address does not belong to this app.') };
  }
  const state = one('state');
  const back = (code: string, description: string): AuthorizeVerdict => ({ ok: false, redirect: errorRedirect(redirectUri, ctx.issuer, code, description, state) });
  if (one('response_type') !== 'code') return back('unsupported_response_type', 'Only response_type=code is supported');
  const challenge = one('code_challenge');
  if (one('code_challenge_method') !== 'S256' || !challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return back('invalid_request', 'PKCE with code_challenge_method=S256 is required');
  }
  // RFC 8707: the token is for one address, and it must be one this stack runs.
  const resource = one('resource');
  if (!resource || !ctx.resources.includes(resource)) return back('invalid_target', 'resource must name this stack’s MCP address');
  const scope = one('scope');
  if (scope !== null && scope.split(' ').some((s) => s !== '' && s !== OAUTH_SCOPE)) return back('invalid_scope', `Only ${OAUTH_SCOPE} is offered`);
  return {
    ok: true,
    request: { client_id: client.client_id, client_name: client.client_name, client_host: client.host, redirect_uri: redirectUri, code_challenge: challenge, state, resource, scope: OAUTH_SCOPE },
  };
}

/**
 * The consent page carries the checked request back as a ticket, signed and
 * bound to the person who saw it: agreeing cannot swap the redirect, the
 * address or the person, and a ticket that sat open too long is dead.
 */
export function signRequest(secret: string, request: AuthorizeRequest, userId: number, now: number): string {
  const payload = Buffer.from(JSON.stringify({ ...request, uid: userId, exp: now + REQUEST_TTL_MS })).toString('base64url');
  const mac = createHmac('sha256', secret).update(`oauth-request.${payload}`).digest('base64url');
  return `${payload}.${mac}`;
}

export function openRequest(secret: string, ticket: unknown, userId: number, now: number): AuthorizeRequest | null {
  if (typeof ticket !== 'string') return null;
  const [payload, mac] = ticket.split('.');
  if (!payload || !mac) return null;
  const expected = Buffer.from(createHmac('sha256', secret).update(`oauth-request.${payload}`).digest('base64url'));
  const actual = Buffer.from(mac);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as AuthorizeRequest & { uid: number; exp: number };
  if (data.uid !== userId || data.exp < now) return null;
  const { uid: _uid, exp: _exp, ...request } = data;
  return request;
}

// ── Grants, codes and tokens ─────────────────────────────────────────────

interface GrantRow {
  id: string;
  org_id: number;
  user_id: number;
  client_id: string;
  client_name: string;
  resource: string;
  scope: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
}

export interface Grant {
  id: string;
  email: string;
  client_id: string;
  client_name: string;
  resource: string;
  scope: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const iso = (ms: number) => new Date(ms).toISOString();
/** Codes are stored as MACs too: a copied database must not redeem a code still in flight. */
const codeMac = (secret: string, code: string) => createHmac('sha256', secret).update(`oauth-code.${code}`).digest('hex');
const tokenMac = (secret: string, kind: 'access' | 'refresh', id: string, tokenSecret: string) =>
  createHmac('sha256', secret).update(`oauth-${kind}.${id}.${tokenSecret}`).digest('hex');

function grantView(db: Database.Database, row: GrantRow): Grant {
  const user = db.prepare('SELECT email FROM users WHERE id = ?').get(row.user_id) as { email: string } | undefined;
  return {
    id: row.id,
    email: user?.email ?? '',
    client_id: row.client_id,
    client_name: row.client_name,
    resource: row.resource,
    scope: row.scope,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
  };
}

/** The person agreed: their grant for this app and address (one, reused), and a code for the app. */
export function approve(db: Database.Database, secret: string, request: AuthorizeRequest, user: UserRow, issuer: string, now: number): { grant: Grant; redirect: string } {
  const existing = db
    .prepare('SELECT * FROM oauth_grants WHERE user_id = ? AND client_id = ? AND resource = ? AND revoked_at IS NULL')
    .get(user.id, request.client_id, request.resource) as GrantRow | undefined;
  const grantId = existing?.id ?? randomBytes(12).toString('hex');
  const code = randomBytes(32).toString('base64url');
  db.transaction(() => {
    if (!existing) {
      db.prepare(
        'INSERT INTO oauth_grants (id, org_id, user_id, client_id, client_name, resource, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(grantId, user.org_id, user.id, request.client_id, request.client_name, request.resource, request.scope, iso(now));
    } else if (existing.client_name !== request.client_name) {
      db.prepare('UPDATE oauth_grants SET client_name = ? WHERE id = ?').run(request.client_name, grantId);
    }
    db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(now - CODE_TTL_MS);
    db.prepare('INSERT INTO oauth_codes (code_hash, grant_id, challenge, redirect_uri, expires_at) VALUES (?, ?, ?, ?, ?)').run(
      codeMac(secret, code),
      grantId,
      request.code_challenge,
      request.redirect_uri,
      now + CODE_TTL_MS,
    );
  })();
  const url = new URL(request.redirect_uri);
  url.searchParams.set('code', code);
  if (request.state !== null) url.searchParams.set('state', request.state);
  // RFC 9207: the app can tell which server answered — mix-up attacks need it not to.
  url.searchParams.set('iss', issuer);
  const row = db.prepare('SELECT * FROM oauth_grants WHERE id = ?').get(grantId) as GrantRow;
  return { grant: grantView(db, row), redirect: url.toString() };
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

function mint(db: Database.Database, secret: string, grantId: string, kind: 'access' | 'refresh', now: number): string {
  const id = randomBytes(12).toString('hex');
  const tokenSecret = randomBytes(32).toString('base64url');
  const ttl = kind === 'access' ? ACCESS_TTL_MS : REFRESH_TTL_MS;
  db.prepare('INSERT INTO oauth_tokens (id, grant_id, kind, mac, expires_at) VALUES (?, ?, ?, ?, ?)').run(id, grantId, kind, tokenMac(secret, kind, id, tokenSecret), now + ttl);
  return `${kind === 'access' ? 'oat' : 'ort'}.${id}.${tokenSecret}`;
}

function issuePair(db: Database.Database, secret: string, grant: GrantRow, now: number): TokenResponse {
  // Expired tokens of any grant go, so the table holds what can still be presented.
  db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').run(now);
  return {
    access_token: mint(db, secret, grant.id, 'access', now),
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: mint(db, secret, grant.id, 'refresh', now),
    scope: grant.scope,
  };
}

export function revokeGrantRow(db: Database.Database, grantId: string, by: string, now: number): void {
  db.transaction(() => {
    db.prepare('UPDATE oauth_grants SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL').run(iso(now), by, grantId);
    db.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(grantId);
    db.prepare('DELETE FROM oauth_codes WHERE grant_id = ?').run(grantId);
  })();
}

/** Every AI app of one person: a password change or "sign out everywhere" ends them with the sessions. */
export function revokeGrantsOf(db: Database.Database, userId: number, by: string, now: number): number {
  const open = db.prepare('SELECT id FROM oauth_grants WHERE user_id = ? AND revoked_at IS NULL').all(userId) as { id: string }[];
  for (const { id } of open) revokeGrantRow(db, id, by, now);
  return open.length;
}

/** A grant whose person and organization are still active, or null. */
function liveGrant(db: Database.Database, grantId: string): { grant: GrantRow; user: UserRow; org: OrgRow } | null {
  const grant = db.prepare('SELECT * FROM oauth_grants WHERE id = ?').get(grantId) as GrantRow | undefined;
  if (!grant || grant.revoked_at !== null) return null;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(grant.user_id) as UserRow | undefined;
  const org = db.prepare('SELECT * FROM organizations WHERE id = ?').get(grant.org_id) as OrgRow | undefined;
  if (!user || user.status !== 'active' || !org || org.status !== 'active') return null;
  return { grant, user, org };
}

const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

/** `grant_type=authorization_code`: one exchange per code, with the verifier that matches its challenge. */
export function exchangeCode(db: Database.Database, secret: string, params: Record<string, unknown>, now: number): TokenResponse {
  const code = typeof params.code === 'string' ? params.code : '';
  const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(codeMac(secret, code)) as
    | { code_hash: string; grant_id: string; challenge: string; redirect_uri: string; expires_at: number; used_at: number | null }
    | undefined;
  if (!row) throw new OAuthError(400, 'invalid_grant', 'Unknown or expired code');
  // A code presented twice was intercepted: whatever it already bought ends too (RFC 6749 § 4.1.2).
  if (row.used_at !== null) {
    revokeGrantRow(db, row.grant_id, 'ps-01:code-reuse', now);
    throw new OAuthError(400, 'invalid_grant', 'The code was already used');
  }
  db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?').run(now, row.code_hash);
  if (row.expires_at < now) throw new OAuthError(400, 'invalid_grant', 'Unknown or expired code');
  const live = liveGrant(db, row.grant_id);
  if (!live) throw new OAuthError(400, 'invalid_grant', 'The grant has ended');
  if (params.client_id !== live.grant.client_id) throw new OAuthError(400, 'invalid_grant', 'The code was issued to another client');
  if (params.redirect_uri !== row.redirect_uri) throw new OAuthError(400, 'invalid_grant', 'redirect_uri does not match the request');
  if (params.resource !== undefined && params.resource !== live.grant.resource) throw new OAuthError(400, 'invalid_target', 'resource does not match the grant');
  const verifier = typeof params.code_verifier === 'string' ? params.code_verifier : '';
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || s256(verifier) !== row.challenge) throw new OAuthError(400, 'invalid_grant', 'code_verifier does not match');
  return issuePair(db, secret, live.grant, now);
}

function findToken(db: Database.Database, secret: string, kind: 'access' | 'refresh', presented: string) {
  const match = (kind === 'access' ? ACCESS_TOKEN_FORMAT : REFRESH_TOKEN_FORMAT).exec(presented);
  if (!match) return null;
  const row = db.prepare('SELECT * FROM oauth_tokens WHERE id = ? AND kind = ?').get(match[1], kind) as
    | { id: string; grant_id: string; mac: string; expires_at: number; rotated_at: number | null }
    | undefined;
  if (!row) return null;
  const expected = Buffer.from(row.mac);
  const actual = Buffer.from(tokenMac(secret, kind, match[1]!, match[2]!));
  return expected.length === actual.length && timingSafeEqual(expected, actual) ? row : null;
}

/** `grant_type=refresh_token`: a new pair, and the presented one is spent. */
export function refreshTokens(db: Database.Database, secret: string, params: Record<string, unknown>, now: number): TokenResponse {
  const row = findToken(db, secret, 'refresh', typeof params.refresh_token === 'string' ? params.refresh_token : '');
  if (!row || row.expires_at < now) throw new OAuthError(400, 'invalid_grant', 'Unknown or expired refresh token');
  if (row.rotated_at !== null) {
    // Spent before: two parties hold it, and only one of them is the app.
    revokeGrantRow(db, row.grant_id, 'ps-01:refresh-reuse', now);
    throw new OAuthError(400, 'invalid_grant', 'The refresh token was already used — the connection has been ended');
  }
  const live = liveGrant(db, row.grant_id);
  if (!live) throw new OAuthError(400, 'invalid_grant', 'The grant has ended');
  if (params.client_id !== live.grant.client_id) throw new OAuthError(400, 'invalid_grant', 'The token was issued to another client');
  if (params.resource !== undefined && params.resource !== live.grant.resource) throw new OAuthError(400, 'invalid_target', 'resource does not match the grant');
  db.prepare('UPDATE oauth_tokens SET rotated_at = ? WHERE id = ?').run(now, row.id);
  return issuePair(db, secret, live.grant, now);
}

/** RFC 7009: an access token ends alone; a refresh token ends the whole connection. Unknown tokens are fine. */
export function revokeToken(db: Database.Database, secret: string, token: unknown, now: number): void {
  if (typeof token !== 'string') return;
  const access = findToken(db, secret, 'access', token);
  if (access) {
    db.prepare('DELETE FROM oauth_tokens WHERE id = ?').run(access.id);
    return;
  }
  const refresh = findToken(db, secret, 'refresh', token);
  if (refresh) revokeGrantRow(db, refresh.grant_id, 'app', now);
}

export interface AccessVerdict {
  valid: boolean;
  grant_id?: string;
  email?: string;
  org_slug?: string;
  client_id?: string;
  client_name?: string;
  scope?: string;
  permissions?: Permission[];
}

/**
 * What the MCP server asks on every request: is this token for ME (`resource`),
 * whose is it, and what do they hold now. A token for another address is
 * `{ valid: false }` exactly as an unknown one is.
 */
export function verifyAccessToken(db: Database.Database, secret: string, token: unknown, resource: unknown, now: number): AccessVerdict {
  if (typeof token !== 'string' || typeof resource !== 'string') return { valid: false };
  const row = findToken(db, secret, 'access', token);
  if (!row || row.expires_at < now) return { valid: false };
  const live = liveGrant(db, row.grant_id);
  if (!live || live.grant.resource !== resource) return { valid: false };
  if (live.grant.last_used_at === null || now - Date.parse(live.grant.last_used_at) >= 60_000) {
    db.prepare('UPDATE oauth_grants SET last_used_at = ? WHERE id = ?').run(iso(now), live.grant.id);
  }
  return {
    valid: true,
    grant_id: live.grant.id,
    email: live.user.email,
    org_slug: live.org.slug,
    client_id: live.grant.client_id,
    client_name: live.grant.client_name,
    scope: live.grant.scope,
    permissions: userPermissions(db, live.user.id),
  };
}

/** For "Meine KI-Apps": the connections to one address, of one person or (for the admin) everyone. */
export function listGrants(db: Database.Database, orgId: number, filter: { email?: string; resource?: string; includeRevoked?: boolean }): Grant[] {
  const rows = db
    .prepare(
      `SELECT g.* FROM oauth_grants g JOIN users u ON u.id = g.user_id
        WHERE g.org_id = ? AND (? IS NULL OR lower(u.email) = lower(?)) AND (? IS NULL OR g.resource = ?) AND (? = 1 OR g.revoked_at IS NULL)
        ORDER BY g.created_at DESC LIMIT 500`,
    )
    .all(orgId, filter.email ?? null, filter.email ?? null, filter.resource ?? null, filter.resource ?? null, filter.includeRevoked ? 1 : 0) as GrantRow[];
  return rows.map((r) => grantView(db, r));
}

/** "Trennen": a grant of this organization (and of this person, when named) ends with all its tokens. */
export function revokeGrant(db: Database.Database, orgId: number, grantId: string, by: string, email: string | undefined, now: number): Grant {
  const row = db
    .prepare('SELECT g.* FROM oauth_grants g JOIN users u ON u.id = g.user_id WHERE g.id = ? AND g.org_id = ? AND (? IS NULL OR lower(u.email) = lower(?))')
    .get(grantId, orgId, email ?? null, email ?? null) as GrantRow | undefined;
  if (!row) throw new OAuthError(404, 'not_found', 'No such connection');
  revokeGrantRow(db, row.id, by, now);
  return grantView(db, db.prepare('SELECT * FROM oauth_grants WHERE id = ?').get(row.id) as GrantRow);
}
