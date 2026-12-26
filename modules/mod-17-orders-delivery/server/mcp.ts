import { appendOnly } from './append-only.js';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type Database from 'better-sqlite3';
import type { Express, NextFunction, Request, Response } from 'express';
import { isAccessLevel, permits, type AccessLevel, type AccessRule } from '@0815software/platform-clients';
import type { SessionCheck, Sessions } from './auth.js';
import { said } from './language.js';

/**
 * This module as an MCP server (copy-in; docs/MCP-CONTRACT.md).
 *
 * The AI assistants a company already has — Claude, ChatGPT, Microsoft
 * Copilot through Copilot Studio — reach the module at `POST /mcp`. What it
 * offers is the module's own business, listed in `server/mcp-tools.ts`; this
 * file is the protocol around it and is identical in every module.
 *
 * Three rules shape it:
 *
 *  - **Off until the admin switches it on.** A fresh install answers 404 at
 *    /mcp. Switching on is `manage`, in the module's own screen; the operator
 *    can forbid it outright with MCP_ALLOWED=false.
 *  - **No second way past the rules.** A tool is an existing route. A call
 *    is replayed through the module's own HTTP stack, with a session of the
 *    person whose key it is — so `auth.ts` and `access.ts` judge it exactly as
 *    they judge the screen, and a tool can never do more than the person could.
 *  - **Reading by default.** A tool whose route needs more than `view` is a
 *    write tool; the admin switches each on by name. Routes that issue,
 *    send, pay, delete or touch rights and settings cannot be tools at all
 *    (`DENIED_ROUTE`).
 *
 * The transport is MCP's Streamable HTTP, answered with plain JSON (no SSE
 * stream: nothing here runs long), stateless — every request carries its key.
 */

// ── Protocol ───────────────────────────────────────────────────────────

/** Protocol revisions this server speaks, newest first; a client's own is echoed when listed. */
export const MCP_PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'] as const;

/** The subset of JSON Schema the tools use — and that `validate` checks. */
export interface JsonSchema {
  type?: 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean' | 'null' | readonly ('string' | 'integer' | 'number' | 'boolean' | 'null' | 'object' | 'array')[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  enum?: readonly (string | number)[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  format?: string;
}

/** What a tool asks its route for: path parameters, query and body. */
export interface McpRouteRequest {
  params?: Record<string, string | number>;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
}

export interface McpResultContext {
  /** Where the person's browser reaches this module, for "open it here" links. */
  origin: string;
}

/**
 * What a tool is good for across the stack (MOD-18's one address): it can be
 * asked a search term (`search`), or a customer's name (`customer`), as
 * `{ query, limit? }`. Listed in `_meta["stack/roles"]` so the stack's
 * `search` and `customer_overview` find it without knowing the module.
 */
export type McpToolRole = 'search' | 'customer';
export const MCP_TOOL_ROLES: readonly McpToolRole[] = ['search', 'customer'];
export const ROLES_META = 'stack/roles';

/**
 * One tool. The level it needs is NOT declared: it is what `server/access.ts`
 * says about its route, so the tool and the screen can never disagree.
 */
export interface McpTool {
  /** `snake_case`, prefixed with the module's area (`stock_check`). */
  name: string;
  /** For people: shown in the settings screen and by the assistant. */
  title: string;
  /** For the model: what it does, when to use it, what comes back. English. */
  description: string;
  /** The existing route it calls: `'GET /api/stock'`. */
  route: string;
  inputSchema: JsonSchema & { type: 'object' };
  outputSchema?: JsonSchema & { type: 'object' };
  /** Arguments that work against the demo data — the copy-in suite calls every tool with them. */
  example: Record<string, unknown>;
  /** What the stack's cross-module tools may ask it (`McpToolRole`); reading tools only. */
  roles?: readonly McpToolRole[];
  /** Arguments → route request. Default: a GET sends them as query, anything else as body. */
  request?(args: Record<string, unknown>): McpRouteRequest;
  /** Route answer → structured content: trimmed to what the assistant needs. Default: as is. */
  result?(data: unknown, ctx: McpResultContext): Record<string, unknown>;
}

/** How the module introduces itself to an assistant. */
export interface McpServerInfo {
  /** The registry slug. */
  name: string;
  /** `MOD-17 Orders & Delivery Notes`. */
  title: string;
  version: string;
  /** A paragraph for the model: what lives here, how the tools fit together. */
  instructions: string;
}

// ── Paging, the same in every tool ─────────────────────────────────────

/** 20 rows unless asked; the next page by `cursor`, which is opaque to the model. */
export const PAGE_PROPERTIES = {
  limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many rows (default 20, at most 50).' },
  cursor: { type: 'string', maxLength: 20, description: 'next_cursor from the previous answer, for the next page.' },
} as const satisfies Record<string, JsonSchema>;

/** The `limit`/`offset` query a module's list route reads, from a tool's arguments. */
export function pageQuery(args: Record<string, unknown>): { limit: number; offset: number } {
  const limit = typeof args.limit === 'number' ? args.limit : 20;
  const offset = typeof args.cursor === 'string' && /^\d{1,9}$/.test(args.cursor) ? Number(args.cursor) : 0;
  return { limit, offset };
}

/** The cursor of the page after this one, or null at the end. */
export function nextCursor(page: { limit?: unknown; offset?: unknown }, total: unknown): string | null {
  const limit = Number(page.limit);
  const offset = Number(page.offset ?? 0);
  return Number.isFinite(limit) && Number(total) > offset + limit ? String(offset + limit) : null;
}

/**
 * Money as tools return it: integer cents for arithmetic and the text the
 * module shows, so an assistant never rounds or formats a sum itself.
 */
export function money(cents: number): { cents: number; text: string } {
  return { cents, text: new Intl.NumberFormat('de-AT', { style: 'currency', currency: 'EUR' }).format(cents / 100) };
}

export const MONEY_SCHEMA = {
  type: 'object',
  properties: { cents: { type: 'integer' }, text: { type: 'string' } },
  required: ['cents', 'text'],
} as const satisfies JsonSchema;

// ── The catalogue's own rules ──────────────────────────────────────────

/**
 * Route segments no tool may name, whatever level the route needs: issuing,
 * sending, paying, deleting, rights, settings, sign-in, bulk export. An
 * assistant drafts; a person does what has legal or outside effect, in the
 * module. Checked when the module starts (`checkCatalogue`) and in the suite.
 */
export const DENIED_ROUTE =
  /\/(finali[sz]e|issue|send|submit|approve|reject|pay|payments?|payment-runs?|refund|credit-notes?|cancel|void|storno|dunning-runs?|sessions?|settings|users?|members?|permissions?|grants?|roles?|keys?|mcp|login|logout|export(\.[a-z]+)?|purge|erase|delete)(\/|$)/i;

const TOOL_NAME = /^[a-z][a-z0-9_]{1,63}$/;
const ROUTE = /^(GET|POST|PUT|PATCH) (\/api\/[A-Za-z0-9_\-/:.]+)$/;

/** `'GET /api/x/:id'` → its parts; throws on anything else. */
export function parseRoute(route: string): { method: 'GET' | 'POST' | 'PUT' | 'PATCH'; path: string } {
  const match = ROUTE.exec(route);
  if (!match) throw new Error(`MCP tool route must be "<GET|POST|PUT|PATCH> /api/…", got ${JSON.stringify(route)}`);
  return { method: match[1] as 'GET' | 'POST' | 'PUT' | 'PATCH', path: match[2]! };
}

/** The level a tool needs: what the policy says about its route. */
export function levelOfTool(tool: McpTool, policy: (method: string, path: string) => AccessLevel): AccessLevel {
  const { method, path } = parseRoute(tool.route);
  return policy(method, path.replace(/:[^/]+/g, '1'));
}

/**
 * Every problem with a catalogue, or none. A module whose tools break a rule
 * does not start (`mountMcp`), the same way bad configuration does not.
 */
export function catalogueProblems(tools: readonly McpTool[], policy: (method: string, path: string) => AccessLevel): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool.name)) problems.push(`${tool.name}: name must be snake_case`);
    if (seen.has(tool.name)) problems.push(`${tool.name}: name is used twice`);
    seen.add(tool.name);
    if (tool.title.trim() === '' || tool.description.trim().length < 20) problems.push(`${tool.name}: needs a title and a real description`);
    let parsed: { path: string } | null = null;
    try {
      parsed = parseRoute(tool.route);
    } catch (err) {
      problems.push(`${tool.name}: ${(err as Error).message}`);
    }
    if (parsed && DENIED_ROUTE.test(parsed.path)) problems.push(`${tool.name}: ${tool.route} is on the deny list`);
    if (parsed && levelOfTool(tool, policy) === 'manage') problems.push(`${tool.name}: ${tool.route} needs manage — no tool may`);
    if (tool.roles && tool.roles.length > 0) {
      if (tool.roles.some((r) => !MCP_TOOL_ROLES.includes(r))) problems.push(`${tool.name}: roles must be ${MCP_TOOL_ROLES.join(' or ')}`);
      if (tool.inputSchema.properties?.query?.type !== 'string') problems.push(`${tool.name}: a tool with roles takes { query: string }`);
      if (parsed && levelOfTool(tool, policy) !== 'view') problems.push(`${tool.name}: only reading tools take roles`);
    }
    const input = validate(tool.inputSchema, tool.example);
    if (input.length > 0) problems.push(`${tool.name}: example does not match inputSchema (${input.join('; ')})`);
  }
  return problems;
}

/**
 * Check a value against the JSON Schema subset above; the problems, or none.
 * Small on purpose (CLAUDE.md: no validation library): types, required,
 * unknown properties, enums, lengths and ranges.
 */
export function validate(schema: JsonSchema, value: unknown, at = '$'): string[] {
  const problems: string[] = [];
  const types = schema.type === undefined ? null : Array.isArray(schema.type) ? schema.type : [schema.type];
  const typeOf = (v: unknown): string =>
    v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v;
  if (types) {
    const actual = typeOf(value);
    const ok = types.some((t) => t === actual || (t === 'number' && actual === 'integer'));
    if (!ok) return [`${at} must be ${types.join(' or ')}`];
  }
  if (schema.enum && !schema.enum.includes(value as string | number)) problems.push(`${at} must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) problems.push(`${at} is too short`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) problems.push(`${at} is too long (max ${schema.maxLength})`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${at} must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${at} must be at most ${schema.maximum}`);
  }
  if (Array.isArray(value) && schema.items) value.forEach((item, i) => problems.push(...validate(schema.items!, item, `${at}[${i}]`)));
  if (typeOf(value) === 'object') {
    const object = value as Record<string, unknown>;
    for (const name of schema.required ?? []) if (object[name] === undefined) problems.push(`${at}.${name} is required`);
    for (const [name, item] of Object.entries(object)) {
      const sub = schema.properties?.[name];
      if (sub) problems.push(...validate(sub, item, `${at}.${name}`));
      else if (schema.additionalProperties === false) problems.push(`${at}.${name} is not a known argument`);
    }
  }
  return problems;
}

// ── Who may change what ────────────────────────────────────────────────

/**
 * The levels of this file's screen routes, for `server/access.ts` to list
 * beside the module's own. Everyone may see the page and keep their own keys;
 * switching anything on, and seeing everyone's keys and calls, is the admin's.
 */
export const MCP_ACCESS_RULES: readonly AccessRule[] = [
  { method: 'GET', path: '/api/mcp', access: 'view' },
  { method: 'PUT', path: '/api/mcp/settings', access: 'manage' },
  { method: 'GET', path: '/api/mcp/keys', access: 'view' },
  { method: 'POST', path: '/api/mcp/keys', access: 'view' },
  { method: 'POST', path: '/api/mcp/keys/:id/revoke', access: 'view' },
  { method: 'GET', path: '/api/mcp/keys/all', access: 'manage' },
  { method: 'GET', path: '/api/mcp/calls', access: 'manage' },
];

/** The row rule beside the policy: your own key, or any key when you manage. */
export function mayRevokeKey(key: { actor: string }, actor: string, access: AccessLevel): boolean {
  return key.actor === actor || access === 'manage';
}

// ── Storage ────────────────────────────────────────────────────────────

export interface McpSettings {
  enabled: boolean;
  /** Personal keys work with any app, so they bypass the list of allowed apps: the admin decides. */
  keys_allowed: boolean;
  /** Write tools switched on, by name. */
  write_tools: string[];
  calls_per_minute: number;
  updated_at: string | null;
  updated_by: string | null;
}

interface KeyRow {
  id: string;
  actor: string;
  label: string;
  scope: string;
  mac: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  revoked_by: string | null;
  last_used_at: number | null;
  level: string;
  checked_at: number;
}

/** A key as the screens see it — never its secret or MAC. */
export interface McpKeyView {
  id: string;
  actor: string;
  label: string;
  scope: AccessLevel;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  status: 'active' | 'expired' | 'revoked';
}

function schema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_settings (
      id               INTEGER PRIMARY KEY CHECK (id = 1),
      enabled          INTEGER NOT NULL DEFAULT 0,
      keys_allowed     INTEGER NOT NULL DEFAULT 0,
      write_tools      TEXT NOT NULL DEFAULT '[]',
      calls_per_minute INTEGER NOT NULL DEFAULT 60,
      updated_at       TEXT,
      updated_by       TEXT
    );
    INSERT OR IGNORE INTO mcp_settings (id) VALUES (1);
    -- Every change to the settings, append-only: who switched what on, when.
    CREATE TABLE IF NOT EXISTS mcp_settings_history (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      at     TEXT NOT NULL,
      actor  TEXT NOT NULL,
      change TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_keys (
      id           TEXT PRIMARY KEY,
      actor        TEXT NOT NULL,
      label        TEXT NOT NULL,
      scope        TEXT NOT NULL,
      mac          TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL,
      revoked_at   INTEGER,
      revoked_by   TEXT,
      last_used_at INTEGER,
      level        TEXT NOT NULL,
      checked_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_keys_actor ON mcp_keys (actor);
    -- Who called which tool, when, and whether it worked — never arguments or
    -- answers: those are the business data the log must not become a copy of.
    CREATE TABLE IF NOT EXISTS mcp_calls (
      id     INTEGER PRIMARY KEY AUTOINCREMENT,
      at     INTEGER NOT NULL,
      actor  TEXT NOT NULL,
      key_id TEXT,
      client TEXT,
      tool   TEXT NOT NULL,
      ok     INTEGER NOT NULL,
      status INTEGER NOT NULL,
      ms     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_calls_at ON mcp_calls (at);
  `);
}

function readSettings(db: Database.Database): McpSettings {
  const row = db.prepare('SELECT * FROM mcp_settings WHERE id = 1').get() as {
    enabled: number;
    keys_allowed: number;
    write_tools: string;
    calls_per_minute: number;
    updated_at: string | null;
    updated_by: string | null;
  };
  let writeTools: string[] = [];
  try {
    const parsed = JSON.parse(row.write_tools) as unknown;
    if (Array.isArray(parsed)) writeTools = parsed.filter((t): t is string => typeof t === 'string');
  } catch {
    // A hand-edited, broken list switches every write tool off — never on.
  }
  return {
    enabled: row.enabled === 1,
    keys_allowed: row.keys_allowed === 1,
    write_tools: writeTools,
    calls_per_minute: row.calls_per_minute,
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function keyView(row: KeyRow, now: number): McpKeyView {
  return {
    id: row.id,
    actor: row.actor,
    label: row.label,
    scope: row.scope as AccessLevel,
    created_at: iso(row.created_at)!,
    expires_at: iso(row.expires_at)!,
    last_used_at: iso(row.last_used_at),
    revoked_at: iso(row.revoked_at),
    status: row.revoked_at !== null ? 'revoked' : row.expires_at < now ? 'expired' : 'active',
  };
}

// ── Keys ───────────────────────────────────────────────────────────────

/**
 * A key is `mcp.<id>.<secret>`. Only `hmac('mcp-key.' + id + secret)` is
 * stored: a database file, and every backup of it, must not hand out working
 * keys. `mcp-key.` is the domain (deploy/test/mac-domains.test.ts) — a key's
 * MAC can never pass for a session's or a handoff ticket's.
 */
function keyMac(secret: string, id: string, keySecret: string): string {
  return createHmac('sha256', secret).update(`mcp-key.${id}.${keySecret}`).digest('hex');
}

const KEY_FORMAT = /^mcp\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
/** PS-01's delegation token (`dlg.<id>.<secret>`); only PS-01 can say what it is worth. */
const DELEGATION_FORMAT = /^dlg\.([a-f0-9]{24})\.([A-Za-z0-9_-]{43})$/;
const MAX_KEY_DAYS = 365;

function lower(a: AccessLevel, b: AccessLevel): AccessLevel {
  return permits(a, b) ? b : a;
}

// ── Mounting ───────────────────────────────────────────────────────────

export interface McpOptions {
  db: Database.Database;
  sessions: Sessions;
  /** The session cookie's name (`auth.ts: COOKIE_NAME`). */
  cookieName: string;
  policy: (method: string, path: string) => AccessLevel;
  tools: readonly McpTool[];
  server: McpServerInfo;
  /** MCP_ALLOWED: the operator's brake. False — the admin cannot switch MCP on. */
  allowed: boolean;
  /** PS-01, asked about a key's person as about a session's (`sso.ts: buildSessionCheck`). */
  check?: SessionCheck | null;
  /** PS-07; best-effort. */
  audit?: (event: { actor: string; action: string; resource: string; metadata?: Record<string, unknown> }) => unknown;
  clock?: () => number;
}

/** What a response body is cut to before it reaches a model. */
const MAX_TEXT = 60_000;
const CALL_RETENTION_MS = 90 * 24 * 3600_000;

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly status = 200,
  ) {
    super(message);
  }
}

/**
 * Mount `/mcp` and the screen routes. Call it right after the session gate
 * (`app.use('/api', requireAuth(…))`): `/mcp` is outside `/api` and brings its
 * own key check; `/api/mcp/*` is behind the gate like every screen route.
 */
export function mountMcp(app: Express, options: McpOptions): void {
  const { db, sessions, cookieName, policy, tools, server, allowed } = options;
  const check = options.check ?? null;
  const clock = options.clock ?? Date.now;
  const audit = (event: Parameters<NonNullable<McpOptions['audit']>>[0]): void => {
    try {
      void options.audit?.(event);
    } catch {
      // Best-effort, like every PS-07 call: an audit outage never fails the change.
    }
  };
  const problems = catalogueProblems(tools, policy);
  if (problems.length > 0) throw new Error(`server/mcp-tools.ts breaks the MCP rules:\n  ${problems.join('\n  ')}`);
  schema(db);
  appendOnly(db, { mcp_settings_history: {} });
  const secret = sessions.config.secret;
  const interval = (sessions.config.revalidateSeconds ?? 60) * 1000;
  const grace = (sessions.config.revalidateGraceSeconds ?? 900) * 1000;
  const levels = new Map(tools.map((t) => [t.name, levelOfTool(t, policy)]));
  const isWrite = (tool: McpTool): boolean => levels.get(tool.name) !== 'view';

  /** The tools one level sees: within its level, and write tools only once switched on. */
  const visible = (level: AccessLevel, settings: McpSettings): McpTool[] =>
    tools.filter((t) => permits(level, levels.get(t.name)!) && (!isWrite(t) || settings.write_tools.includes(t.name)));

  const actorOf = (res: Response): string => res.locals.actor as string;
  const accessOf = (res: Response): AccessLevel => (isAccessLevel(res.locals.access) ? res.locals.access : 'view');

  // ── The loopback a tool call is replayed through ────────────────────
  // The module's own HTTP stack, on 127.0.0.1 only and on a port of its own
  // choosing, so the request passes hardening, the session gate, the access
  // policy and the route exactly as a request from the screen does.
  let loop: Promise<string> | null = null;
  const loopback = (): Promise<string> => {
    loop ??= new Promise<string>((resolve, reject) => {
      const httpServer: Server = createServer(app);
      httpServer.once('error', reject);
      httpServer.listen(0, '127.0.0.1', () => {
        // Never what keeps the process alive.
        httpServer.unref();
        resolve(`http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`);
      });
    });
    return loop;
  };

  sessions.alsoEnd((actor, by, now) =>
    db.prepare('UPDATE mcp_keys SET revoked_at = ?, revoked_by = ? WHERE actor = ? AND revoked_at IS NULL AND expires_at >= ?').run(now, by, actor, now).changes,
  );

  // ── Key → person and level ──────────────────────────────────────────
  const findKey = (presented: string): KeyRow | null => {
    const match = KEY_FORMAT.exec(presented);
    if (!match) return null;
    const row = db.prepare('SELECT * FROM mcp_keys WHERE id = ?').get(match[1]) as KeyRow | undefined;
    if (!row) return null;
    const expected = Buffer.from(row.mac);
    const actual = Buffer.from(keyMac(secret, match[1]!, match[2]!));
    return expected.length === actual.length && timingSafeEqual(expected, actual) ? row : null;
  };

  /**
   * The level a key works at now: its scope, never above what the person
   * holds. With PS-01 the person's level is asked again like a session's —
   * a disabled person's keys stop within the same window, and are revoked;
   * so are those made before a password change or "sign out everywhere".
   */
  const levelOfKey = async (row: KeyRow, now: number): Promise<AccessLevel | null> => {
    if (!isAccessLevel(row.scope) || !isAccessLevel(row.level)) return null;
    let level: AccessLevel = row.level;
    if (check && now - row.checked_at >= interval) {
      const verdict = await check({ kind: 'directory', email: row.actor }).catch(() => ({ status: 'unreachable' as const }));
      const overtaken = verdict.status === 'valid' && verdict.signedOutAt != null && row.created_at < verdict.signedOutAt;
      if (verdict.status === 'ended' || overtaken) {
        db.prepare('UPDATE mcp_keys SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL').run(now, 'ps-01', row.id);
        return null;
      }
      if (verdict.status === 'valid') {
        level = verdict.access;
        db.prepare('UPDATE mcp_keys SET level = ?, checked_at = ? WHERE id = ?').run(level, now, row.id);
      } else if (now - row.checked_at > grace) {
        return null;
      }
    }
    return lower(row.scope, level);
  };

  const presentedKey = (req: Request): string | null => {
    const header = req.headers.authorization;
    if (typeof header === 'string' && /^Bearer\s+/i.test(header)) return header.replace(/^Bearer\s+/i, '').trim();
    const apiKey = req.headers['x-api-key'];
    return typeof apiKey === 'string' ? apiKey.trim() : null;
  };

  // Per key, per minute — in memory: a restart forgets the window, which only ever lets one more minute through.
  const windows = new Map<string, { start: number; count: number }>();
  const overLimit = (keyId: string, limit: number, now: number): boolean => {
    const window = windows.get(keyId);
    if (!window || now - window.start >= 60_000) {
      windows.set(keyId, { start: now, count: 1 });
      return false;
    }
    window.count += 1;
    return window.count > limit;
  };

  const logCall = (entry: { actor: string; keyId: string; client: string | null; tool: string; ok: boolean; status: number; ms: number }, now: number): void => {
    db.prepare('INSERT INTO mcp_calls (at, actor, key_id, client, tool, ok, status, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      now,
      entry.actor,
      entry.keyId,
      entry.client,
      entry.tool,
      entry.ok ? 1 : 0,
      entry.status,
      entry.ms,
    );
    db.prepare('DELETE FROM mcp_calls WHERE at < ?').run(now - CALL_RETENTION_MS);
  };

  // ── One tool call ───────────────────────────────────────────────────
  const callTool = async (
    tool: McpTool,
    args: Record<string, unknown>,
    who: { actor: string; level: AccessLevel; ip: string; origin: string },
  ): Promise<{ result: Record<string, unknown>; status: number }> => {
    const problems = validate(tool.inputSchema, args);
    if (problems.length > 0) return { status: 422, result: toolError(`Invalid arguments: ${problems.join('; ')}`) };
    const { method, path } = parseRoute(tool.route);
    const routeRequest = tool.request ? tool.request(args) : method === 'GET' ? { query: args as McpRouteRequest['query'] } : { body: args };
    let concrete = path;
    for (const [name, value] of Object.entries(routeRequest.params ?? {})) {
      // encodeURIComponent leaves `..` alone and `fetch` resolves it: the call would reach another route than the tool's.
      if (/^\.{1,2}$/.test(String(value))) return { status: 404, result: toolError(`Not found: "${String(value)}" is no ${name}`) };
      concrete = concrete.replace(`:${name}`, encodeURIComponent(String(value)));
    }
    if (concrete.includes('/:')) return { status: 422, result: toolError(`Missing a path parameter for ${tool.route}`) };
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(routeRequest.query ?? {})) {
      if (value !== undefined && value !== null && value !== '') search.set(name, String(value));
    }
    // A session of the person, for this one call, ended right after it.
    const token = sessions.create(who.actor, who.level);
    const sessionId = token.split('.')[1]!;
    try {
      const base = await loopback();
      const response = await fetch(`${base}${concrete}${search.size > 0 ? `?${search}` : ''}`, {
        method,
        headers: {
          Cookie: `${cookieName}=${encodeURIComponent(token)}`,
          Accept: 'application/json',
          'X-Forwarded-For': who.ip,
          ...(routeRequest.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: routeRequest.body !== undefined ? JSON.stringify(routeRequest.body) : undefined,
      });
      const data = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) {
        const body = (data ?? {}) as { error?: unknown; details?: unknown };
        const message =
          response.status === 403
            ? 'Your access level in this module does not allow this.'
            : response.status === 404
              ? `Not found: ${typeof body.error === 'string' ? body.error : 'no such record'}`
              : typeof body.error === 'string'
                ? body.error
                : `The module answered ${response.status}`;
        const details = Array.isArray(body.details)
          ? ` — ${(body.details as { field?: string; message?: string }[]).map((d) => `${d.field ?? ''} ${d.message ?? ''}`.trim()).join('; ')}`
          : '';
        return { status: response.status, result: toolError(`${message}${details}`) };
      }
      const structured = tool.result ? tool.result(data, { origin: who.origin }) : asObject(data);
      let text = JSON.stringify(structured);
      if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}… (cut: ask for fewer rows)`;
      return { status: response.status, result: { content: [{ type: 'text', text }], structuredContent: structured, isError: false } };
    } finally {
      sessions.revoke(sessionId, who.actor);
    }
  };

  // ── POST /mcp ───────────────────────────────────────────────────────
  const rpc = async (req: Request, res: Response): Promise<void> => {
    const now = clock();
    const settings = readSettings(db);
    if (!allowed || !settings.enabled) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    // No browser page talks to this endpoint; one that tries is a DNS-rebinding or cross-site attempt.
    if (req.headers.origin !== undefined) {
      res.status(403).json({ error: 'Browser requests are refused' });
      return;
    }
    const unauthorized = (description: string): void => {
      res.setHeader('WWW-Authenticate', `Bearer realm="${server.name}", error="invalid_token", error_description="${description}"`);
      res.status(401).json({ error: 'Authentication required', details: [{ field: 'authorization', message: description }] });
    };
    const presented = presentedKey(req);
    if (!presented) return unauthorized('A personal MCP key is required');
    let key: { id: string; actor: string };
    let level: AccessLevel;
    const delegation = DELEGATION_FORMAT.exec(presented);
    if (delegation) {
      // A delegation from PS-01 (docs/AI-AGENTS-PLAN.md § 8): an AI agent's
      // run for a person who is not there. PS-01 says, on every request, who
      // it stands for and what they hold NOW; it reads only — writing waits
      // for proposals a person approves. Personal keys being switched off does
      // not stop it: the admin switched the server on, and PS-01 vouches.
      if (!check) return unauthorized('Delegations need PS-01 Identity');
      const verdict = await check({ kind: 'delegation', token: presented }).catch(() => ({ status: 'unreachable' as const }));
      if (verdict.status !== 'valid' || !verdict.actor) return unauthorized('The delegation is not valid here');
      key = { id: `dlg:${delegation[1]}`, actor: verdict.actor };
      level = lower('view', verdict.access);
    } else {
      if (!settings.keys_allowed) return unauthorized('Personal keys are switched off here');
      const row = findKey(presented);
      if (!row || row.revoked_at !== null || row.expires_at < now) return unauthorized('The key is unknown, revoked or expired');
      const keyLevel = await levelOfKey(row, now);
      if (!keyLevel) return unauthorized('The key no longer has access here');
      if (row.last_used_at === null || now - row.last_used_at >= 60_000) {
        db.prepare('UPDATE mcp_keys SET last_used_at = ? WHERE id = ?').run(now, row.id);
      }
      key = row;
      level = keyLevel;
    }

    const message = req.body as unknown;
    const reply = (id: unknown, payload: { result: unknown } | { error: { code: number; message: string } }, status = 200): void => {
      res.status(status).json({ jsonrpc: '2.0', id: id ?? null, ...payload });
    };
    if (Array.isArray(message)) return reply(null, { error: { code: -32600, message: 'Batches are not supported' } }, 400);
    if (typeof message !== 'object' || message === null || (message as { jsonrpc?: unknown }).jsonrpc !== '2.0') {
      return reply(null, { error: { code: -32600, message: 'Not a JSON-RPC 2.0 message' } }, 400);
    }
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
    // A notification (`notifications/initialized`) or a response: nothing to answer.
    if (id === undefined || typeof method !== 'string') {
      res.status(202).end();
      return;
    }
    const p = (typeof params === 'object' && params !== null ? params : {}) as Record<string, unknown>;
    try {
      switch (method) {
        case 'initialize': {
          const asked = p.protocolVersion;
          const version = MCP_PROTOCOL_VERSIONS.find((v) => v === asked) ?? MCP_PROTOCOL_VERSIONS[0];
          return reply(id, {
            result: {
              protocolVersion: version,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: server.name, title: server.title, version: server.version },
              instructions: server.instructions,
            },
          });
        }
        case 'ping':
          return reply(id, { result: {} });
        case 'tools/list':
          return reply(id, {
            result: {
              tools: visible(level, settings).map((tool) => {
                const readOnly = !isWrite(tool);
                return {
                  name: tool.name,
                  title: said(tool.title),
                  description: tool.description,
                  inputSchema: tool.inputSchema,
                  ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
                  ...(tool.roles && tool.roles.length > 0 ? { _meta: { [ROLES_META]: tool.roles } } : {}),
                  annotations: { title: said(tool.title), readOnlyHint: readOnly, destructiveHint: false, idempotentHint: readOnly, openWorldHint: false },
                };
              }),
            },
          });
        case 'tools/call': {
          const name = p.name;
          const tool = visible(level, settings).find((t) => t.name === name);
          if (!tool) throw new RpcError(-32602, `Unknown tool: ${String(name)}`);
          if (overLimit(key.id, settings.calls_per_minute, now)) throw new RpcError(-32000, 'Too many calls — wait a minute', 429);
          const args = (typeof p.arguments === 'object' && p.arguments !== null ? p.arguments : {}) as Record<string, unknown>;
          const client = clientOf(req);
          const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() || req.protocol;
          const started = clock();
          const { result, status } = await callTool(tool, args, { actor: key.actor, level, ip: req.ip ?? '127.0.0.1', origin: `${proto}://${req.headers.host ?? 'localhost'}` });
          logCall({ actor: key.actor, keyId: key.id, client, tool: tool.name, ok: result.isError !== true, status, ms: clock() - started }, now);
          return reply(id, { result });
        }
        default:
          throw new RpcError(-32601, `Unknown method: ${method}`);
      }
    } catch (err) {
      if (err instanceof RpcError) return reply(id, { error: { code: err.code, message: err.message } }, err.status);
      throw err;
    }
  };

  app.post('/mcp', (req: Request, res: Response, next: NextFunction) => {
    rpc(req, res).catch(next);
  });
  // No server-sent stream to open, and no session to end: the server is stateless.
  app.all('/mcp', (req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: `${req.method} is not supported at /mcp` });
  });

  // ── The screen ──────────────────────────────────────────────────────
  app.get('/api/mcp', (_req, res) => {
    const settings = readSettings(db);
    const level = accessOf(res);
    res.json({
      allowed,
      settings,
      endpoint: '/mcp',
      server: { name: server.name, title: server.title },
      tools: tools.map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        route: t.route,
        level: levels.get(t.name),
        write: isWrite(t),
        enabled: !isWrite(t) || settings.write_tools.includes(t.name),
        mine: permits(level, levels.get(t.name)!),
      })),
    });
  });

  app.put('/api/mcp/settings', (req, res) => {
    const input = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<string, unknown>;
    const errors: { field: string; message: string }[] = [];
    const flag = (field: string): boolean | undefined => {
      const v = input[field];
      if (v === undefined) return undefined;
      if (typeof v !== 'boolean') errors.push({ field, message: `${field} must be true or false` });
      return v === true;
    };
    const enabled = flag('enabled');
    const keysAllowed = flag('keys_allowed');
    let writeTools: string[] | undefined;
    if (input.write_tools !== undefined) {
      const writable = new Set(tools.filter(isWrite).map((t) => t.name));
      if (!Array.isArray(input.write_tools) || input.write_tools.some((t) => typeof t !== 'string' || !writable.has(t))) {
        errors.push({ field: 'write_tools', message: `write_tools must list write tools of this module: ${[...writable].join(', ') || 'none'}` });
      } else writeTools = [...new Set(input.write_tools as string[])].sort();
    }
    let perMinute: number | undefined;
    if (input.calls_per_minute !== undefined) {
      const n = input.calls_per_minute;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 600) errors.push({ field: 'calls_per_minute', message: 'calls_per_minute must be a whole number between 1 and 600' });
      else perMinute = n;
    }
    if (errors.length > 0) {
      res.status(422).json({ error: 'Validation failed', details: errors });
      return;
    }
    if (enabled === true && !allowed) {
      res.status(409).json({ error: 'The operator has switched MCP off for this installation (MCP_ALLOWED=false)' });
      return;
    }
    const before = readSettings(db);
    const after: McpSettings = {
      ...before,
      ...(enabled !== undefined ? { enabled } : {}),
      ...(keysAllowed !== undefined ? { keys_allowed: keysAllowed } : {}),
      ...(writeTools !== undefined ? { write_tools: writeTools } : {}),
      ...(perMinute !== undefined ? { calls_per_minute: perMinute } : {}),
    };
    const changed = (['enabled', 'keys_allowed', 'write_tools', 'calls_per_minute'] as const).filter(
      (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]),
    );
    if (changed.length > 0) {
      const actor = actorOf(res);
      const at = new Date(clock()).toISOString();
      const change = Object.fromEntries(changed.map((k) => [k, { from: before[k], to: after[k] }]));
      db.transaction(() => {
        db.prepare('UPDATE mcp_settings SET enabled = ?, keys_allowed = ?, write_tools = ?, calls_per_minute = ?, updated_at = ?, updated_by = ? WHERE id = 1').run(
          after.enabled ? 1 : 0,
          after.keys_allowed ? 1 : 0,
          JSON.stringify(after.write_tools),
          after.calls_per_minute,
          at,
          actor,
        );
        db.prepare('INSERT INTO mcp_settings_history (at, actor, change) VALUES (?, ?, ?)').run(at, actor, JSON.stringify(change));
      })();
      audit({ actor, action: 'mcp.settings_changed', resource: `mcp:${server.name}`, metadata: change });
    }
    res.json({ settings: readSettings(db) });
  });

  app.get('/api/mcp/keys', (_req, res) => {
    const now = clock();
    const rows = db.prepare('SELECT * FROM mcp_keys WHERE actor = ? ORDER BY created_at DESC').all(actorOf(res)) as KeyRow[];
    res.json({ keys: rows.map((r) => keyView(r, now)) });
  });

  app.get('/api/mcp/keys/all', (_req, res) => {
    const now = clock();
    const rows = db.prepare('SELECT * FROM mcp_keys ORDER BY actor, created_at DESC').all() as KeyRow[];
    res.json({ keys: rows.map((r) => keyView(r, now)) });
  });

  app.post('/api/mcp/keys', (req, res) => {
    const settings = readSettings(db);
    if (!allowed || !settings.enabled || !settings.keys_allowed) {
      res.status(409).json({ error: 'Personal MCP keys are not switched on here — ask the admin' });
      return;
    }
    const input = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<string, unknown>;
    const level = accessOf(res);
    const errors: { field: string; message: string }[] = [];
    const label = typeof input.label === 'string' ? input.label.trim() : '';
    if (label === '' || label.length > 80) errors.push({ field: 'label', message: 'label is required (max 80 characters), e.g. the app it is for' });
    const scope = input.scope ?? 'view';
    // A key reads, or reads and drafts; nothing over MCP ever manages.
    if (scope !== 'view' && scope !== 'edit') errors.push({ field: 'scope', message: 'scope must be view or edit' });
    else if (!permits(level, scope)) errors.push({ field: 'scope', message: `your level here is ${level}; a key cannot have more` });
    const days = input.expires_in_days ?? 90;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_KEY_DAYS) {
      errors.push({ field: 'expires_in_days', message: `expires_in_days must be a whole number between 1 and ${MAX_KEY_DAYS}` });
    }
    if (errors.length > 0) {
      res.status(422).json({ error: 'Validation failed', details: errors });
      return;
    }
    const now = clock();
    const actor = actorOf(res);
    const id = randomBytes(16).toString('base64url');
    const keySecret = randomBytes(32).toString('base64url');
    db.prepare(
      'INSERT INTO mcp_keys (id, actor, label, scope, mac, created_at, expires_at, level, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, actor, label, scope, keyMac(secret, id, keySecret), now, now + (days as number) * 86_400_000, level, now);
    audit({ actor, action: 'mcp.key_created', resource: `mcp-key:${id}`, metadata: { label, scope } });
    const row = db.prepare('SELECT * FROM mcp_keys WHERE id = ?').get(id) as KeyRow;
    // The only time the key is ever shown.
    res.status(201).json({ key: keyView(row, now), secret: `mcp.${id}.${keySecret}`, endpoint: '/mcp' });
  });

  app.post('/api/mcp/keys/:id/revoke', (req, res) => {
    const row = db.prepare('SELECT * FROM mcp_keys WHERE id = ?').get(req.params.id) as KeyRow | undefined;
    const actor = actorOf(res);
    // Someone else's key is not even confirmed to exist for a person who may not revoke it.
    if (!row || !mayRevokeKey(row, actor, accessOf(res))) {
      res.status(404).json({ error: 'Key not found' });
      return;
    }
    const now = clock();
    if (row.revoked_at === null) {
      db.prepare('UPDATE mcp_keys SET revoked_at = ?, revoked_by = ? WHERE id = ?').run(now, actor, row.id);
      audit({ actor, action: 'mcp.key_revoked', resource: `mcp-key:${row.id}`, metadata: { owner: row.actor } });
    }
    res.json({ key: keyView(db.prepare('SELECT * FROM mcp_keys WHERE id = ?').get(row.id) as KeyRow, now) });
  });

  app.get('/api/mcp/calls', (_req, res) => {
    const rows = db.prepare('SELECT at, actor, key_id, client, tool, ok, status, ms FROM mcp_calls ORDER BY id DESC LIMIT 200').all() as {
      at: number;
      ok: number;
    }[];
    res.json({ calls: rows.map((r) => ({ ...r, at: iso(r.at), ok: r.ok === 1 })) });
  });
}

function toolError(text: string): Record<string, unknown> {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Structured content must be an object; a bare list becomes `{ items }`. */
function asObject(data: unknown): Record<string, unknown> {
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) return data as Record<string, unknown>;
  return { items: data };
}

/** Which assistant called, as it named itself — logged, never trusted for anything. */
function clientOf(req: Request): string | null {
  const agent = req.headers['user-agent'];
  return typeof agent === 'string' && agent !== '' ? agent.slice(0, 120) : null;
}
