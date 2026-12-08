import type { ProviderEntry } from './provider-registry.js';
import { DomainError } from './errors.js';
import { checkEgressTarget, egressFetch, enforceEgress, OPEN_EGRESS, type EgressPolicy, type ResolveHost } from './egress.js';

/** Injectable HTTP client (returns status + body text) so tests stay offline. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; maxBytes?: number },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string>; headers?: { get(name: string): string | null } }>;

/**
 * Redirects are handed back to the caller, not followed: `guardedFetch` vetted
 * this URL, not wherever a 302 points next, so following one would let any
 * upstream bounce the proxied call — auth headers included — into the private
 * network. The timeout keeps a silent upstream from pinning a request open.
 */
const UPSTREAM_TIMEOUT_MS = 30_000;

/**
 * The real client, its connection pinned to an address the policy approved:
 * `guardedFetch` judges the name first, and this judges the addresses the
 * socket actually uses, so an upstream's DNS cannot answer public for the
 * one and private for the other.
 */
export function upstreamFetch(egress: EgressPolicy = OPEN_EGRESS, resolveHost?: ResolveHost): FetchLike {
  const send = egressFetch(egress, resolveHost);
  return async (url, init) => {
    const res = await send(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    return { ok: res.ok, status: res.status, text: res.text, headers: res.headers };
  };
}

export const defaultFetch: FetchLike = upstreamFetch();

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * Wrap an HTTP client so every outbound call is judged first.
 *
 * This service proxies calls to URLs that come from a connection's stored
 * credentials — a `base_url` an operator typed. Wrapping the client rather than
 * each call site means the OAuth token exchange and refresh are covered by the
 * same rule as the proxy itself; there is no second door.
 */
export function guardedFetch(inner: FetchLike, policy: EgressPolicy, resolveHost?: ResolveHost): FetchLike {
  return async (url, init) => {
    const verdict = await checkEgressTarget(url, policy, resolveHost);
    if (!enforceEgress(verdict, policy, 'ps-05', url)) {
      throw new DomainError(403, `Refused outbound request: ${verdict.reason ?? 'internal target'}`);
    }
    return inner(url, init);
  };
}

/** Build the auth headers for a connection from its decrypted credentials. */
export function authHeaders(entry: ProviderEntry, creds: Record<string, unknown>): Record<string, string> {
  switch (entry.auth_type) {
    case 'basic': {
      const token = Buffer.from(`${str(creds.username)}:${str(creds.password)}`).toString('base64');
      return { authorization: `Basic ${token}` };
    }
    case 'apikey': {
      const header = str(creds.api_key_header) || 'x-api-key';
      return { [header]: str(creds.api_key) };
    }
    case 'bearer':
    case 'oauth2':
    default:
      return { authorization: `Bearer ${str(creds.access_token) || str(creds.token) || str(creds.api_key)}` };
  }
}

function baseUrl(entry: ProviderEntry, creds: Record<string, unknown>): string {
  // Generic REST/GraphQL providers carry their base URL in the credentials.
  return entry.base_url || str(creds.base_url) || str(creds.endpoint);
}

export interface ProxyResult {
  status: number;
  ok: boolean;
  body: string;
}

/** Proxy a REST call through a connection, injecting the provider auth. */
export async function proxyRest(
  entry: ProviderEntry,
  creds: Record<string, unknown>,
  req: { method: string; path: string; query?: Record<string, string>; body?: unknown },
  fetchImpl: FetchLike,
): Promise<ProxyResult> {
  const base = baseUrl(entry, creds).replace(/\/$/, '');
  const qs = req.query && Object.keys(req.query).length ? `?${new URLSearchParams(req.query).toString()}` : '';
  const url = `${base}${req.path.startsWith('/') ? '' : '/'}${req.path}${qs}`;
  const method = (req.method || 'GET').toUpperCase();
  const headers: Record<string, string> = { 'content-type': 'application/json', ...authHeaders(entry, creds) };
  const res = await fetchImpl(url, {
    method,
    headers,
    body: req.body !== undefined && method !== 'GET' ? JSON.stringify(req.body) : undefined,
  });
  return { status: res.status, ok: res.ok, body: await res.text() };
}

/** Proxy a GraphQL query through a connection. */
export async function proxyGraphql(
  entry: ProviderEntry,
  creds: Record<string, unknown>,
  req: { query: string; variables?: Record<string, unknown> },
  fetchImpl: FetchLike,
): Promise<ProxyResult> {
  const url = baseUrl(entry, creds) || 'https://example.invalid/graphql';
  const headers: Record<string, string> = { 'content-type': 'application/json', ...authHeaders(entry, creds) };
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query: req.query, variables: req.variables ?? {} }),
  });
  return { status: res.status, ok: res.ok, body: await res.text() };
}
