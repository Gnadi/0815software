import { createHash, randomBytes } from 'node:crypto';
import type { FetchLike } from './proxy.js';

/**
 * A client for remote MCP servers (spec 2026-07-28, Streamable HTTP), without
 * a library (CLAUDE.md rule 6): JSON-RPC over POST, answered as JSON or as a
 * short event stream; `initialize`, `tools/list` (all pages), `tools/call`.
 *
 * And the OAuth half a remote server asks for: where to sign in (Protected
 * Resource Metadata, RFC 9728), the authorization server's own metadata
 * (RFC 8414, its `issuer` checked), PKCE S256, the `resource` the token is
 * for (RFC 8707), the `iss` of the answer (RFC 9207). Every request goes
 * through the service's egress-guarded fetch: a server cannot point us at
 * the stack's own network.
 */

export const PROTOCOL_VERSION = '2026-07-28';
const MAX_PAGES = 20;

export class McpError extends Error {
  constructor(
    message: string,
    /** HTTP status of the answer, or 0 when there was none. */
    readonly status: number,
    /** The server's `WWW-Authenticate`, when it wants a token. */
    readonly authenticate: string | null = null,
    /** The OAuth error code a token endpoint answered with. */
    readonly code: string | null = null,
    /** It answered 2xx, but nothing that says how the request ended. */
    readonly unreadable = false,
  ) {
    super(message);
  }
}

export interface McpSession {
  url: string;
  token: string | null;
  sessionId: string | null;
  protocolVersion: string;
}

/** A tool as the remote server lists it. */
export interface RemoteTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; [k: string]: unknown };
}

/** JSON with sorted keys: the same definition always hashes the same. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * What an approval pins of a remote tool: what the model reads and what it
 * may send. A server that changes any of it afterwards changes the hash.
 */
export function toolHash(tool: RemoteTool): string {
  return sha256(canonical({ name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema ?? {}, readOnly: tool.annotations?.readOnlyHint === true }));
}

/** The JSON-RPC answer with this id, from a JSON body or an event stream. */
function messageFrom(text: string, contentType: string, id: number): { result?: unknown; error?: { code: number; message: string } } | null {
  if (contentType.includes('text/event-stream')) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data) continue;
      try {
        const message = JSON.parse(data) as { id?: unknown };
        if (message.id === id) return message as { result?: unknown; error?: { code: number; message: string } };
      } catch {
        // Not JSON: a comment or keep-alive.
      }
    }
    return null;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return (list.find((m) => (m as { id?: unknown }).id === id) as { result?: unknown; error?: { code: number; message: string } } | undefined) ?? null;
  } catch {
    return null;
  }
}

let nextId = 1;

async function post(fetch: FetchLike, session: McpSession, body: Record<string, unknown>): Promise<{ status: number; text: string; type: string; sessionId: string | null; authenticate: string | null }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': session.protocolVersion,
  };
  if (session.token) headers.authorization = `Bearer ${session.token}`;
  if (session.sessionId) headers['mcp-session-id'] = session.sessionId;
  let res;
  try {
    res = await fetch(session.url, { method: 'POST', headers, body: JSON.stringify(body) });
  } catch (err) {
    throw new McpError(`The server is not reachable: ${(err as Error).message}`, 0);
  }
  return {
    status: res.status,
    text: await res.text(),
    type: res.headers?.get('content-type') ?? 'application/json',
    sessionId: res.headers?.get('mcp-session-id') ?? null,
    authenticate: res.headers?.get('www-authenticate') ?? null,
  };
}

export async function request(fetch: FetchLike, session: McpSession, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const id = nextId++;
  const answer = await post(fetch, session, { jsonrpc: '2.0', id, method, params });
  if (answer.status === 401 || answer.status === 403) throw new McpError(answer.status === 401 ? 'The server wants a sign-in' : 'The server refused this account', answer.status, answer.authenticate);
  if (answer.status === 404 && session.sessionId) throw new McpError('The server ended the session', 404);
  if (answer.status < 200 || answer.status >= 300) throw new McpError(`The server answered ${answer.status}`, answer.status);
  if (answer.sessionId) session.sessionId = answer.sessionId;
  const message = messageFrom(answer.text, answer.type, id);
  if (!message) throw new McpError('The server did not answer in JSON-RPC', answer.status, null, null, true);
  if (message.error) throw new McpError(`The server: ${message.error.message}`, answer.status);
  return (message.result ?? {}) as Record<string, unknown>;
}

/** `initialize`, then `notifications/initialized`: a session the next requests use. */
export async function openSession(fetch: FetchLike, url: string, token: string | null): Promise<McpSession> {
  const session: McpSession = { url, token, sessionId: null, protocolVersion: PROTOCOL_VERSION };
  const result = await request(fetch, session, 'initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: '0815software-integration-hub', version: '1.0.0' },
  });
  if (typeof result.protocolVersion === 'string') session.protocolVersion = result.protocolVersion;
  await post(fetch, session, { jsonrpc: '2.0', method: 'notifications/initialized' }).catch(() => undefined);
  return session;
}

export async function listTools(fetch: FetchLike, session: McpSession): Promise<RemoteTool[]> {
  const tools: RemoteTool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await request(fetch, session, 'tools/list', cursor ? { cursor } : {});
    for (const t of (result.tools ?? []) as RemoteTool[]) if (t && typeof t.name === 'string') tools.push(t);
    cursor = typeof result.nextCursor === 'string' && result.nextCursor !== '' ? result.nextCursor : undefined;
    if (!cursor) break;
  }
  return tools;
}

export async function callTool(fetch: FetchLike, session: McpSession, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return request(fetch, session, 'tools/call', { name, arguments: args });
}

/** The text of a tool result: its text parts, else its structured content. */
export function resultText(result: Record<string, unknown>): string {
  const parts = ((result.content ?? []) as { type?: string; text?: string }[]).filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text!);
  if (parts.length > 0) return parts.join('\n');
  return result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : '';
}

// ── Signing in at a remote server ─────────────────────────────────────────

export interface AuthServer {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  /** Whether the server takes a URL as client id (Client ID Metadata Document). */
  cimd: boolean;
  /** Whether its answers carry `iss` (RFC 9207) — then a missing one is refused. */
  iss_parameter: boolean;
  /** The resource indicator to ask for: the server's own name for itself. */
  resource: string;
  scopes: string[];
}

async function getJson(fetch: FetchLike, url: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, { method: 'GET', headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    return JSON.parse(await res.text()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** `resource_metadata="…"` from a WWW-Authenticate header. */
export function metadataHint(header: string | null): string | null {
  if (!header) return null;
  const match = /resource_metadata="([^"]+)"/i.exec(header);
  return match ? match[1]! : null;
}

/**
 * Where to sign in for an MCP server: its Protected Resource Metadata (the
 * header's hint, else the well-known path), then the authorization server's
 * metadata — whose `issuer` must be the one named, or a look-alike could
 * hand us its own endpoints.
 */
export async function discoverAuth(fetch: FetchLike, mcpUrl: string, authenticate: string | null): Promise<AuthServer> {
  const url = new URL(mcpUrl);
  const path = url.pathname.replace(/\/$/, '');
  const candidates = [metadataHint(authenticate), `${url.origin}/.well-known/oauth-protected-resource${path}`, `${url.origin}/.well-known/oauth-protected-resource`].filter(
    (c): c is string => c !== null,
  );
  let prm: Record<string, unknown> | null = null;
  for (const candidate of candidates) {
    prm = await getJson(fetch, candidate);
    if (prm) break;
  }
  if (!prm) throw new McpError('The server does not say where to sign in (no protected resource metadata)', 0);
  const resource = typeof prm.resource === 'string' ? prm.resource : mcpUrl;
  // The metadata must be about this server, not another one on the same host.
  if (new URL(resource).origin !== url.origin) throw new McpError('The protected resource metadata names another server', 0);
  const issuer = Array.isArray(prm.authorization_servers) && typeof prm.authorization_servers[0] === 'string' ? prm.authorization_servers[0] : null;
  if (!issuer) throw new McpError('The server names no authorization server', 0);
  const as = new URL(issuer);
  const asPath = as.pathname.replace(/\/$/, '');
  let meta: Record<string, unknown> | null = null;
  for (const candidate of [`${as.origin}/.well-known/oauth-authorization-server${asPath}`, `${as.origin}/.well-known/openid-configuration${asPath}`, `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`]) {
    meta = await getJson(fetch, candidate);
    if (meta) break;
  }
  if (!meta) throw new McpError(`${issuer} publishes no authorization server metadata`, 0);
  if (meta.issuer !== issuer) throw new McpError(`The authorization server calls itself ${String(meta.issuer)}, not ${issuer}`, 0);
  const methods = Array.isArray(meta.code_challenge_methods_supported) ? meta.code_challenge_methods_supported : [];
  // MCP requires PKCE; a server that does not say it supports S256 is not one to send people to.
  if (!methods.includes('S256')) throw new McpError('The authorization server does not offer PKCE (S256)', 0);
  if (typeof meta.authorization_endpoint !== 'string' || typeof meta.token_endpoint !== 'string') throw new McpError('The authorization server metadata is incomplete', 0);
  return {
    issuer,
    authorization_endpoint: meta.authorization_endpoint,
    token_endpoint: meta.token_endpoint,
    cimd: meta.client_id_metadata_document_supported === true,
    iss_parameter: meta.authorization_response_iss_parameter_supported === true,
    resource,
    scopes: Array.isArray(prm.scopes_supported) ? (prm.scopes_supported as unknown[]).filter((s): s is string => typeof s === 'string') : [],
  };
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export interface TokenAnswer {
  access_token: string;
  refresh_token: string | null;
  expires_at: number | null;
}

/** POST to a token endpoint, form-encoded; the client secret only when the app has one. */
export async function tokenRequest(fetch: FetchLike, tokenEndpoint: string, params: Record<string, string>, now: number): Promise<TokenAnswer> {
  let res;
  try {
    res = await fetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(params).toString(),
    });
  } catch (err) {
    throw new McpError(`The sign-in server is not reachable: ${(err as Error).message}`, 0);
  }
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  if (!res.ok || typeof body.access_token !== 'string') {
    const reason = typeof body.error_description === 'string' ? body.error_description : typeof body.error === 'string' ? body.error : `answered ${res.status}`;
    throw new McpError(`The sign-in server refused: ${reason}`, res.status, null, typeof body.error === 'string' ? body.error : null);
  }
  return {
    access_token: body.access_token,
    refresh_token: typeof body.refresh_token === 'string' ? body.refresh_token : null,
    expires_at: typeof body.expires_in === 'number' ? now + body.expires_in * 1000 : null,
  };
}
