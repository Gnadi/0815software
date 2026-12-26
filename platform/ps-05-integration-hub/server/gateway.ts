import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { nowIso } from './auth.js';
import { decrypt, encrypt } from './crypto.js';
import { said, t } from './language.js';
import { DomainError, fail } from './errors.js';
import type { FieldError } from '../shared/types.js';
import type { FetchLike } from './proxy.js';
import {
  callTool,
  canonical,
  discoverAuth,
  listTools,
  McpError,
  openSession,
  pkce,
  resultText,
  sha256,
  tokenRequest,
  toolHash,
  type RemoteTool,
} from './mcp-client.js';
import { entraEndpoints, fillTemplate, graphScopes, GraphError, M365_ACTIONS, runGraphAction, WORKIQ_TEMPLATE, type ActionMapping } from './m365.js';
import { browserAct, runSignedIn, BROWSER_ACTIONS, type BrowserRule, type BrowserSeam } from './browser.js';
import { DEFAULT_SEARCH_PRICE_MICROCENTS, normalizeSite, SEARCH_PROVIDERS, WEB_ACTIONS, webRead, webRefusal, webSearch, type SearchProvider, type WebRule } from './web.js';

/**
 * The connector gateway (docs/AI-AGENTS-PLAN.md § 6, § 10): the one place an
 * agent reaches anything outside the stack. A connector is requested, set up,
 * tried and APPROVED as one version — address, sign-in, the actions picked,
 * per action the text the model reads, its schema and whether it reads or
 * writes — hashed and pinned. Every call is checked against that version
 * here, not only in the module: a remote server that changes a tool after the
 * approval gets the action blocked and the connector marked changed, and the
 * model never reads a description nobody approved (tool poisoning).
 *
 * Module-agnostic: callers are machines granted `connectors` (MOD-18), which
 * decide who may request and who may approve — PS-05 records the actor they
 * name. No content is logged; the call log has who, which run, which action,
 * how long and how big.
 */

export const gatewaySchema = `
  CREATE TABLE IF NOT EXISTS gateway_connectors (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    name              TEXT    NOT NULL,
    -- 'mcp': any remote MCP server (template 'workiq' for Microsoft's);
    -- 'm365_graph': the Graph action pack built into this service;
    -- 'web': searching and reading the open web (server/web.ts);
    -- 'browser': a visible browser run by PS-13 (server/browser.ts).
    kind              TEXT    NOT NULL CHECK (kind IN ('mcp','m365_graph','web','browser')),
    template          TEXT    CHECK (template IS NULL OR template IN ('workiq')),
    prefix            TEXT    NOT NULL,
    status            TEXT    NOT NULL DEFAULT 'requested'
                      CHECK (status IN ('requested','draft','active','changed','withdrawn')),
    reason            TEXT    NOT NULL DEFAULT '',
    requested_by      TEXT    NOT NULL,
    settings          TEXT    NOT NULL DEFAULT '{}',   -- no secrets
    secret_encrypted  TEXT,                            -- client secret / company token, AES-GCM
    discovered        TEXT,                            -- the last tools/list, as offered for approval
    discovered_at     TEXT,
    created_at        TEXT    NOT NULL,
    updated_at        TEXT    NOT NULL
  );
  CREATE TABLE IF NOT EXISTS gateway_versions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    connector_id  INTEGER NOT NULL REFERENCES gateway_connectors(id),
    version       INTEGER NOT NULL,
    definition    TEXT    NOT NULL,   -- canonical JSON
    hash          TEXT    NOT NULL,   -- sha256 of definition
    approved_by   TEXT    NOT NULL,
    approved_at   TEXT    NOT NULL,
    UNIQUE (connector_id, version)
  );
  CREATE TABLE IF NOT EXISTS gateway_accounts (
    connector_id          INTEGER NOT NULL REFERENCES gateway_connectors(id),
    person                TEXT    NOT NULL,
    credentials_encrypted TEXT    NOT NULL,
    external_account      TEXT,
    connected_at          TEXT    NOT NULL,
    PRIMARY KEY (connector_id, person)
  );
  CREATE TABLE IF NOT EXISTS gateway_oauth_states (
    state         TEXT    PRIMARY KEY,
    connector_id  INTEGER NOT NULL,
    person        TEXT    NOT NULL,
    flow          TEXT    NOT NULL,   -- JSON: verifier, endpoints, client, return address
    expires_at    INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS gateway_calls (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    connector_id  INTEGER NOT NULL,
    action        TEXT    NOT NULL,
    person        TEXT    NOT NULL,
    run_id        TEXT,
    test          INTEGER NOT NULL DEFAULT 0,
    ok            INTEGER NOT NULL,
    error         TEXT,
    duration_ms   INTEGER NOT NULL,
    bytes         INTEGER NOT NULL,
    at            TEXT    NOT NULL
  );
  CREATE TABLE IF NOT EXISTS gateway_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    connector_id  INTEGER NOT NULL,
    type          TEXT    NOT NULL,
    actor         TEXT    NOT NULL,
    meta          TEXT    NOT NULL DEFAULT '{}',
    at            TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gateway_calls  ON gateway_calls(connector_id, at);
  CREATE INDEX IF NOT EXISTS idx_gateway_events ON gateway_events(connector_id, id);
`;

/**
 * Writes that carried a key, and how they ended — so a repeated request never
 * writes twice. No arguments and no answer: their hash tells a repeat from a
 * corrected one, and what was written stands at the other side.
 */
export const gatewayWriteSchema = `
  CREATE TABLE IF NOT EXISTS gateway_writes (
    connector_id  INTEGER NOT NULL,
    person        TEXT    NOT NULL,
    key           TEXT    NOT NULL,
    request_hash  TEXT    NOT NULL,   -- sha256 of action and arguments
    state         TEXT    NOT NULL CHECK (state IN ('sent','done','refused','unknown')),
    at            TEXT    NOT NULL,
    PRIMARY KEY (connector_id, person, key)
  );
`;

export type ConnectorStatus = 'requested' | 'draft' | 'active' | 'changed' | 'withdrawn';
export type AuthMode = 'person' | 'company' | 'none';

export interface ConnectorSettings {
  url?: string;
  auth_mode?: AuthMode;
  /** Entra tenant (id or domain) for Microsoft sign-in. */
  tenant?: string;
  /** A registered app's id, when the server takes no URL as client id (Entra always). */
  client_id?: string;
  /** Who may use a company sign-in (emails). */
  allowed_people?: string[];
  daily_limit?: number;
  /** Web: who answers web_search (its key is the connector's secret); unset — no searching. */
  search_provider?: SearchProvider;
  /** Web: what one search costs, in millionths of a cent — counted into the run's cost. */
  search_price_microcents?: number;
  /** Web: `public` (minus the block list) or `list`. */
  site_rule?: 'public' | 'list';
  allowed_sites?: string[];
  blocked_sites?: string[];
  /** Web: may a run that also reads company data read the web (then only the listed sites)? */
  with_company_data?: boolean;
  /** Browser: where the run's person may take over to sign in — exact hosts. */
  login_sites?: string[];
  /** Browser: may a person confirm another sign-in website for themselves? Off unless the admin says so. */
  self_confirm_logins?: boolean;
  /**
   * Browser: preview addresses a check agent tests (§ 4a) — exact origins,
   * usually inside the network. PS-13 opens one only where its own
   * BROWSER_PREVIEW_ORIGINS names it too.
   */
  preview_sites?: string[];
}

interface ConnectorRow {
  id: number;
  name: string;
  kind: 'mcp' | 'm365_graph' | 'web' | 'browser';
  template: 'workiq' | null;
  prefix: string;
  status: ConnectorStatus;
  reason: string;
  requested_by: string;
  settings: string;
  secret_encrypted: string | null;
  discovered: string | null;
  discovered_at: string | null;
  created_at: string;
  updated_at: string;
}

/** One action as offered for approval. */
export interface OfferedAction {
  name: string;
  title: string;
  description: string;
  input_schema: Record<string, unknown>;
  /** What the system offers: `read` only when the server or our pack says so. */
  access: 'read' | 'write';
  personal_data: boolean;
  /** The remote tool behind it and its hash; null for the Graph pack. */
  remote_tool: string | null;
  hash: string;
  mapping?: ActionMapping;
  /** Work IQ: the mapped tool is not on the server. */
  missing?: boolean;
}

/** One action as approved: what is pinned. */
export interface ApprovedAction extends OfferedAction {
  /** Approved stricter or after an explicit review of a writing tool. */
  reviewed_read?: boolean;
}

export interface Definition {
  url: string | null;
  auth_mode: AuthMode;
  actions: ApprovedAction[];
  /** Web: the rule for websites, pinned with the version — a new list is a new approval. */
  web?: WebRule & { search_provider: SearchProvider | null };
  /** Browser: the web rule and the login list, pinned the same way. */
  browser?: BrowserRule;
}

const DEFAULT_DAILY_LIMIT = 500;
/**
 * A browser counts every click and every page as a call — one run easily
 * makes 30 to 50 — so its connector starts far higher. The admin sets
 * either one per connector (`daily_limit`).
 */
const DEFAULT_BROWSER_DAILY_LIMIT = 5_000;
const defaultDailyLimit = (row: { kind: string }) => (row.kind === 'browser' ? DEFAULT_BROWSER_DAILY_LIMIT : DEFAULT_DAILY_LIMIT);
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_RESULT = 100_000;
const NAME_RE = /^[a-z][a-z0-9_]{0,59}$/;

export interface GatewayDeps {
  db: Database.Database;
  key: Buffer;
  fetch: FetchLike;
  now: () => number;
  /** This service's public address: the callback and its client document hang off it. */
  selfBaseUrl: string;
  /** Origins a sign-in may send the person back to (GATEWAY_RETURN_ORIGINS). */
  returnOrigins: readonly string[];
  /** PS-13 (BROWSER_URL); null — browser connectors cannot run. */
  browser?: BrowserSeam | null;
}

const invalid = (field: string, message: string): never => fail(422, 'Validation failed', [{ field, message }]);
const iso = (ms: number) => nowIso(ms);

export const clientDocumentUrl = (selfBaseUrl: string) => `${selfBaseUrl.replace(/\/$/, '')}/oauth/client.json`;
export const callbackUrl = (selfBaseUrl: string) => `${selfBaseUrl.replace(/\/$/, '')}/oauth/callback`;

/** What PS-05 publishes as its client id to servers that take a URL (CIMD). */
export function clientDocument(selfBaseUrl: string): Record<string, unknown> {
  return {
    client_id: clientDocumentUrl(selfBaseUrl),
    client_name: t('0815software Integrations'),
    redirect_uris: [callbackUrl(selfBaseUrl)],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

function settingsOf(row: ConnectorRow): ConnectorSettings {
  return JSON.parse(row.settings) as ConnectorSettings;
}

function slugPrefix(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
  // Hyphens, like a module's slug: an action reads `order-desk.list_orders`.
  return /^[a-z]/.test(slug) ? slug : `c-${slug || 'connector'}`;
}

function actionName(tool: string): string {
  const name = tool.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+/, '').slice(0, 60);
  return /^[a-z]/.test(name) ? name : `t_${name}`;
}

function event(db: Database.Database, connectorId: number, type: string, actor: string, meta: Record<string, unknown>, now: number): void {
  db.prepare('INSERT INTO gateway_events (connector_id, type, actor, meta, at) VALUES (?, ?, ?, ?, ?)').run(connectorId, type, actor, JSON.stringify(meta), iso(now));
}

export function loadConnector(db: Database.Database, id: number): ConnectorRow {
  const row = db.prepare('SELECT * FROM gateway_connectors WHERE id = ?').get(id) as ConnectorRow | undefined;
  if (!row) fail(404, 'Connector not found');
  return row;
}

function latestVersion(db: Database.Database, id: number): { version: number; definition: Definition; hash: string; approved_by: string; approved_at: string } | null {
  const row = db.prepare('SELECT * FROM gateway_versions WHERE connector_id = ? ORDER BY version DESC LIMIT 1').get(id) as
    | { version: number; definition: string; hash: string; approved_by: string; approved_at: string }
    | undefined;
  return row ? { ...row, definition: JSON.parse(row.definition) as Definition } : null;
}

/** For the screens: never a secret, never a token. */
/**
 * An action as people read it. The title is translated on the way out only:
 * what is stored and hashed stays English, or a company that changes its
 * language would find every approved connector locked as changed.
 */
export const shownAction = <A extends { title: string }>(action: A): A => ({ ...action, title: said(action.title) });

export function mapConnector(db: Database.Database, row: ConnectorRow, now: number) {
  const settings = settingsOf(row);
  const version = latestVersion(db, row.id);
  const accounts = db.prepare('SELECT person, external_account, connected_at FROM gateway_accounts WHERE connector_id = ? ORDER BY person').all(row.id) as {
    person: string;
    external_account: string | null;
    connected_at: string;
  }[];
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    template: row.template,
    prefix: row.prefix,
    status: row.status,
    reason: row.reason,
    requested_by: row.requested_by,
    settings: { ...settings, auth_mode: settings.auth_mode ?? defaultAuthMode(row), daily_limit: settings.daily_limit ?? defaultDailyLimit(row) },
    has_secret: row.secret_encrypted !== null,
    discovered: row.discovered ? (JSON.parse(row.discovered) as OfferedAction[]).map(shownAction) : null,
    discovered_at: row.discovered_at,
    version: version && { version: version.version, hash: version.hash, approved_by: version.approved_by, approved_at: version.approved_at, definition: { ...version.definition, actions: version.definition.actions.map(shownAction) } },
    accounts,
    calls_today: callsToday(db, row.id, now),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function defaultAuthMode(row: ConnectorRow): AuthMode {
  return row.kind === 'm365_graph' || row.template === 'workiq' ? 'person' : 'none';
}

/** The browser rule as the settings say now: the web rule and the login list. */
function browserRuleOf(settings: ConnectorSettings): BrowserRule {
  const { search_provider: _none, ...web } = webRuleOf(settings);
  const previews = [...(settings.preview_sites ?? [])].sort();
  // Absent rather than empty: an approval pinned before previews existed stays what it was.
  return { ...web, login_sites: [...(settings.login_sites ?? [])].sort(), self_confirm_logins: settings.self_confirm_logins ?? false, ...(previews.length > 0 ? { preview_sites: previews } : {}) };
}

/** The web rule as the settings say now: what an approval would pin. */
function webRuleOf(settings: ConnectorSettings): WebRule & { search_provider: SearchProvider | null } {
  return {
    rule: settings.site_rule ?? 'public',
    allowed_sites: [...(settings.allowed_sites ?? [])].sort(),
    blocked_sites: [...(settings.blocked_sites ?? [])].sort(),
    with_company_data: settings.with_company_data ?? false,
    search_provider: settings.search_provider ?? null,
  };
}

function callsToday(db: Database.Database, id: number, now: number): number {
  const day = iso(now).slice(0, 10);
  return (db.prepare("SELECT COUNT(*) AS n FROM gateway_calls WHERE connector_id = ? AND test = 0 AND substr(at, 1, 10) = ?").get(id, day) as { n: number }).n;
}

export function listConnectors(db: Database.Database, now: number) {
  return (db.prepare('SELECT * FROM gateway_connectors ORDER BY id').all() as ConnectorRow[]).map((r) => mapConnector(db, r, now));
}

export function connectorEvents(db: Database.Database, id: number) {
  return (db.prepare('SELECT type, actor, meta, at FROM gateway_events WHERE connector_id = ? ORDER BY id').all(id) as { type: string; actor: string; meta: string; at: string }[]).map((e) => ({
    ...e,
    meta: JSON.parse(e.meta) as Record<string, unknown>,
  }));
}

// ── Request, set up, withdraw ──────────────────────────────────────────

export function requestConnector(db: Database.Database, input: { name: string; kind: string; template?: unknown; reason?: unknown; actor: string }, now: number) {
  if (input.kind !== 'mcp' && input.kind !== 'm365_graph' && input.kind !== 'web' && input.kind !== 'browser') invalid('kind', 'must be mcp, m365_graph, web or browser');
  const template = input.template === undefined || input.template === null || input.template === '' ? null : input.template;
  if (template !== null && (template !== 'workiq' || input.kind !== 'mcp')) invalid('template', 'only workiq, with kind mcp');
  // Both Microsoft kinds share one prefix: an agent says m365.mail_search,
  // whichever the admin set up (docs/AI-AGENTS-PLAN.md § 5).
  // `web` and `m365` belong to the built-in kinds: a remote server named
  // "Web" must not pass for the connector whose rule keeps company data in.
  const own = slugPrefix(input.name);
  const prefix =
    input.kind === 'm365_graph' || template === 'workiq' ? 'm365' : input.kind === 'web' ? 'web' : input.kind === 'browser' ? 'browser' : own === 'web' || own === 'm365' || own === 'browser' ? `${own}-mcp` : own;
  const settings: ConnectorSettings = template === 'workiq' ? { url: WORKIQ_TEMPLATE.url } : {};
  const at = iso(now);
  const info = db
    .prepare('INSERT INTO gateway_connectors (name, kind, template, prefix, reason, requested_by, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(input.name, input.kind, template, prefix, typeof input.reason === 'string' ? input.reason.slice(0, 2000) : '', input.actor, JSON.stringify(settings), at, at);
  const id = Number(info.lastInsertRowid);
  event(db, id, 'requested', input.actor, { kind: input.kind, template }, now);
  return loadConnector(db, id);
}

function httpsUrl(raw: unknown, field: string): string {
  if (typeof raw !== 'string') return invalid(field, 'is required');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return invalid(field, 'must be a URL');
  }
  // http only for a server on this machine (development); the egress guard decides the rest.
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) invalid(field, 'must be https');
  if (url.username || url.password || url.hash) invalid(field, 'must carry no credentials or fragment');
  return url.toString();
}

export function configureConnector(deps: GatewayDeps, id: number, b: Record<string, unknown>, actor: string) {
  const { db, key, now } = deps;
  const row = loadConnector(db, id);
  if (row.status === 'withdrawn') fail(409, 'The connector was withdrawn — request it again');
  const settings = settingsOf(row);
  const errors: FieldError[] = [];
  if (row.kind === 'mcp' && b.url !== undefined) settings.url = httpsUrl(b.url, 'url');
  if (b.auth_mode !== undefined) {
    if (b.auth_mode !== 'person' && b.auth_mode !== 'company' && b.auth_mode !== 'none') errors.push({ field: 'auth_mode', message: 'must be person, company or none' });
    // Microsoft is signed in per person: no shared mailbox behind an agent.
    else if (row.prefix === 'm365' && b.auth_mode !== 'person') errors.push({ field: 'auth_mode', message: 'Microsoft 365 signs in per person' });
    // The web is public: nobody signs in, the search key is the connector's.
    else if (row.kind === 'web' && b.auth_mode !== 'none') errors.push({ field: 'auth_mode', message: 'The web connector does not sign in' });
    // The person signs in themselves, in the browser, where the login list allows.
    else if (row.kind === 'browser' && b.auth_mode !== 'none') errors.push({ field: 'auth_mode', message: 'The browser connector does not sign in — its person does, in the browser' });
    else settings.auth_mode = b.auth_mode;
  }
  for (const field of ['tenant', 'client_id'] as const) {
    if (b[field] === undefined) continue;
    if (b[field] === null || b[field] === '') delete settings[field];
    else if (typeof b[field] !== 'string' || !/^[\w.\-:/]{1,200}$/.test(b[field])) errors.push({ field, message: 'is not valid' });
    else settings[field] = b[field];
  }
  if (b.allowed_people !== undefined) {
    if (!Array.isArray(b.allowed_people) || b.allowed_people.some((p) => typeof p !== 'string' || !/^\S{1,320}$/.test(p))) {
      errors.push({ field: 'allowed_people', message: 'must be a list of people (emails)' });
    } else settings.allowed_people = [...new Set((b.allowed_people as string[]).map((p) => p.toLowerCase()))];
  }
  if (b.daily_limit !== undefined) {
    if (!Number.isInteger(b.daily_limit) || (b.daily_limit as number) < 1 || (b.daily_limit as number) > 100_000) errors.push({ field: 'daily_limit', message: 'must be 1 to 100000' });
    else settings.daily_limit = b.daily_limit as number;
  }
  if (row.kind === 'web') webSettings(settings, b, errors);
  if (row.kind === 'browser') {
    // No searching in the browser: a query would leave through the search engine's page anyway.
    for (const field of ['search_provider', 'search_price_microcents'] as const) if (b[field] !== undefined) errors.push({ field, message: 'The browser connector does not search' });
    webSettings(settings, { ...b, search_provider: undefined, search_price_microcents: undefined }, errors);
    browserSettings(settings, b, errors);
  }
  if (errors.length > 0) fail(422, 'Validation failed', errors);
  let secret = row.secret_encrypted;
  if (b.secret === null) secret = null;
  else if (typeof b.secret === 'string' && b.secret !== '') secret = encrypt(key, b.secret);

  const before = settingsOf(row);
  const authChanged =
    settings.auth_mode !== before.auth_mode ||
    settings.url !== before.url ||
    settings.tenant !== before.tenant ||
    settings.client_id !== before.client_id ||
    (row.kind === 'web' && canonical(webRuleOf(settings)) !== canonical(webRuleOf(before))) ||
    (row.kind === 'browser' && canonical(browserRuleOf(settings)) !== canonical(browserRuleOf(before)));
  // Address or sign-in changed after an approval: what was approved no longer
  // describes what would run, so the connector waits for a new one.
  const status: ConnectorStatus = row.status === 'requested' ? 'draft' : row.status === 'active' && authChanged ? 'changed' : row.status;
  db.prepare('UPDATE gateway_connectors SET settings = ?, secret_encrypted = ?, status = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(settings), secret, status, iso(now()), id);
  event(db, id, 'configured', actor, { fields: Object.keys(b).filter((k) => k !== 'secret' && k !== 'actor'), secret: typeof b.secret === 'string' ? 'replaced' : b.secret === null ? 'removed' : 'kept', status }, now());
  return loadConnector(db, id);
}

function webSettings(settings: ConnectorSettings, b: Record<string, unknown>, errors: FieldError[]): void {
  if (b.search_provider !== undefined) {
    if (b.search_provider === null || b.search_provider === '') delete settings.search_provider;
    else if (!(SEARCH_PROVIDERS as readonly unknown[]).includes(b.search_provider)) errors.push({ field: 'search_provider', message: `must be ${SEARCH_PROVIDERS.join(' or ')}` });
    else settings.search_provider = b.search_provider as SearchProvider;
  }
  if (b.search_price_microcents !== undefined) {
    const n = b.search_price_microcents;
    if (!Number.isInteger(n) || (n as number) < 0 || (n as number) > 100_000_000) errors.push({ field: 'search_price_microcents', message: 'must be 0 to 100000000 (one euro)' });
    else settings.search_price_microcents = n as number;
  }
  if (b.site_rule !== undefined) {
    if (b.site_rule !== 'public' && b.site_rule !== 'list') errors.push({ field: 'site_rule', message: 'must be public or list' });
    else settings.site_rule = b.site_rule;
  }
  for (const field of ['allowed_sites', 'blocked_sites'] as const) {
    if (b[field] === undefined) continue;
    const raw = b[field];
    if (!Array.isArray(raw) || raw.length > 500 || raw.some((x) => typeof x !== 'string')) {
      errors.push({ field, message: 'must be a list of at most 500 websites' });
      continue;
    }
    const sites = (raw as string[]).map((x) => ({ x, site: normalizeSite(x) }));
    const bad = sites.find((e) => e.site === null && e.x.trim() !== '');
    if (bad) errors.push({ field, message: `${JSON.stringify(bad.x.slice(0, 80))} is not a website (e.g. example.com)` });
    else settings[field] = [...new Set(sites.map((e) => e.site).filter((x): x is string => x !== null))];
  }
  if (b.with_company_data !== undefined) {
    if (typeof b.with_company_data !== 'boolean') errors.push({ field: 'with_company_data', message: 'must be true or false' });
    else settings.with_company_data = b.with_company_data;
  }
}

function browserSettings(settings: ConnectorSettings, b: Record<string, unknown>, errors: FieldError[]): void {
  if (b.login_sites !== undefined) {
    const raw = b.login_sites;
    if (!Array.isArray(raw) || raw.length > 200 || raw.some((x) => typeof x !== 'string')) errors.push({ field: 'login_sites', message: 'must be a list of at most 200 websites' });
    else {
      // Exact hosts: a sign-in on login.example.com is not one on example.com.
      const sites = (raw as string[]).map((x) => ({ x, site: x.trim() === '' ? null : normalizeSite(x) }));
      const bad = sites.find((e) => e.site === null && e.x.trim() !== '');
      if (bad) errors.push({ field: 'login_sites', message: `${JSON.stringify(bad.x.slice(0, 80))} is not a website (e.g. portal.example.com)` });
      else settings.login_sites = [...new Set(sites.map((e) => e.site).filter((x): x is string => x !== null))];
    }
  }
  if (b.self_confirm_logins !== undefined) {
    if (typeof b.self_confirm_logins !== 'boolean') errors.push({ field: 'self_confirm_logins', message: 'must be true or false' });
    else settings.self_confirm_logins = b.self_confirm_logins;
  }
  if (b.preview_sites !== undefined) {
    const raw = b.preview_sites;
    if (!Array.isArray(raw) || raw.length > 20 || raw.some((x) => typeof x !== 'string')) errors.push({ field: 'preview_sites', message: 'must be a list of at most 20 addresses' });
    else {
      // Exact origins — scheme, host and port: one preview, not its whole network.
      const origins = (raw as string[]).filter((x) => x.trim() !== '').map((x) => ({ x, origin: previewOrigin(x) }));
      const bad = origins.find((e) => e.origin === null);
      if (bad) errors.push({ field: 'preview_sites', message: `${JSON.stringify(bad.x.slice(0, 80))} is not an address like http://preview.firma.internal:3000` });
      else settings.preview_sites = [...new Set(origins.map((e) => e.origin!))];
    }
  }
}

function previewOrigin(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function withdrawConnector(db: Database.Database, id: number, actor: string, reason: string, now: number) {
  loadConnector(db, id);
  db.prepare("UPDATE gateway_connectors SET status = 'withdrawn', updated_at = ? WHERE id = ?").run(iso(now), id);
  event(db, id, 'withdrawn', actor, { reason }, now);
  return loadConnector(db, id);
}

// ── Accounts and sign-in ─────────────────────────────────────────────────

interface Credentials {
  access_token: string;
  refresh_token: string | null;
  expires_at: number | null;
  token_endpoint: string;
  client_id: string;
  resource: string | null;
}

interface Flow {
  verifier: string;
  issuer: string;
  token_endpoint: string;
  client_id: string;
  resource: string | null;
  iss_required: boolean;
  return_to: string;
}

function isMicrosoft(row: ConnectorRow): boolean {
  return row.prefix === 'm365';
}

/** The scopes to ask for: from the approved actions, else the offered ones (the admin's first sign-in). */
function microsoftScope(db: Database.Database, row: ConnectorRow): string {
  if (row.template === 'workiq') return WORKIQ_TEMPLATE.scope;
  const version = latestVersion(db, row.id);
  const names = version ? version.definition.actions.map((a) => a.name) : M365_ACTIONS.filter((a) => a.access === 'read').map((a) => a.name);
  return graphScopes(names);
}

export async function beginConnect(deps: GatewayDeps, id: number, person: string, returnTo: unknown): Promise<{ authorize_url: string }> {
  const { db, fetch, now, selfBaseUrl } = deps;
  const row = loadConnector(db, id);
  if (row.status === 'withdrawn' || row.status === 'requested') fail(409, row.status === 'withdrawn' ? 'The connector was withdrawn' : 'The connector is not set up yet');
  const settings = settingsOf(row);
  if ((settings.auth_mode ?? defaultAuthMode(row)) !== 'person') fail(409, 'This connector does not sign in per person');
  if (typeof returnTo !== 'string') invalid('return_to', 'is required');
  let back: URL;
  try {
    back = new URL(returnTo as string);
  } catch {
    return invalid('return_to', 'must be a URL');
  }
  // The callback redirects the browser there with the outcome: only to the
  // stack's own screens, or an open redirect would hang off this service.
  if (!deps.returnOrigins.includes(back.origin)) invalid('return_to', 'is not an allowed origin (GATEWAY_RETURN_ORIGINS)');

  let authorizeEndpoint: string;
  let flow: Omit<Flow, 'verifier' | 'return_to'>;
  let scope: string | null;
  if (isMicrosoft(row)) {
    if (!settings.tenant || !settings.client_id) fail(409, 'Enter the Entra tenant and the app (client) id first');
    const entra = entraEndpoints(settings.tenant!);
    authorizeEndpoint = entra.authorization_endpoint;
    flow = { issuer: entra.issuer, token_endpoint: entra.token_endpoint, client_id: settings.client_id!, resource: null, iss_required: false };
    scope = microsoftScope(db, row);
  } else {
    if (!settings.url) fail(409, 'Enter the server address first');
    let authenticate: string | null = null;
    try {
      await openSession(fetch, settings.url!, null);
    } catch (err) {
      if (err instanceof McpError && err.status === 401) authenticate = err.authenticate;
      else if (!(err instanceof McpError)) throw err;
    }
    const as = await discoverAuth(fetch, settings.url!, authenticate).catch((err: unknown) => fail(502, err instanceof McpError ? err.message : 'Sign-in discovery failed'));
    // A registered app wins; otherwise our own client document, if the server takes one.
    const clientId = settings.client_id ?? (as.cimd ? clientDocumentUrl(selfBaseUrl) : null);
    if (!clientId) fail(409, 'The server takes no client document: register an app there and enter its client id');
    authorizeEndpoint = as.authorization_endpoint;
    flow = { issuer: as.issuer, token_endpoint: as.token_endpoint, client_id: clientId!, resource: as.resource, iss_required: as.iss_parameter };
    scope = as.scopes.length > 0 ? as.scopes.join(' ') : null;
  }
  const { verifier, challenge } = pkce();
  const state = randomBytes(24).toString('base64url');
  db.prepare('DELETE FROM gateway_oauth_states WHERE expires_at < ?').run(now());
  db.prepare('INSERT INTO gateway_oauth_states (state, connector_id, person, flow, expires_at) VALUES (?, ?, ?, ?, ?)').run(
    state,
    id,
    person,
    JSON.stringify({ ...flow, verifier, return_to: back.toString() } satisfies Flow),
    now() + STATE_TTL_MS,
  );
  const url = new URL(authorizeEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', flow.client_id);
  url.searchParams.set('redirect_uri', callbackUrl(selfBaseUrl));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (scope) url.searchParams.set('scope', scope);
  if (flow.resource) url.searchParams.set('resource', flow.resource);
  return { authorize_url: url.toString() };
}

/** The browser comes back: where to send it next, with the outcome in the query. */
export async function finishConnect(deps: GatewayDeps, query: Record<string, unknown>): Promise<string> {
  const { db, key, fetch, now, selfBaseUrl } = deps;
  const state = typeof query.state === 'string' ? query.state : '';
  const row = db.prepare('SELECT * FROM gateway_oauth_states WHERE state = ?').get(state) as
    | { state: string; connector_id: number; person: string; flow: string; expires_at: number }
    | undefined;
  if (!row || row.expires_at < now()) fail(400, 'This sign-in expired or was already used — start it again');
  // Single use, whatever happens next.
  db.prepare('DELETE FROM gateway_oauth_states WHERE state = ?').run(state);
  const flow = JSON.parse(row!.flow) as Flow;
  const back = new URL(flow.return_to);
  back.searchParams.set('connector', String(row!.connector_id));
  const outcome = (error: string | null) => {
    if (error) back.searchParams.set('error', error.slice(0, 200));
    else back.searchParams.set('connected', '1');
    return back.toString();
  };
  if (typeof query.error === 'string') return outcome(typeof query.error_description === 'string' ? query.error_description : query.error);
  // RFC 9207: an answer that names another issuer came from a mix-up, not from our sign-in.
  if (query.iss !== undefined || flow.iss_required) {
    if (query.iss !== flow.issuer) return outcome('The answer came from another sign-in server');
  }
  if (typeof query.code !== 'string' || query.code === '') return outcome('The sign-in server sent no code');
  const settings = settingsOf(loadConnector(db, row!.connector_id));
  const params: Record<string, string> = {
    grant_type: 'authorization_code',
    code: query.code,
    redirect_uri: callbackUrl(selfBaseUrl),
    client_id: flow.client_id,
    code_verifier: flow.verifier,
  };
  if (flow.resource) params.resource = flow.resource;
  const connector = loadConnector(db, row!.connector_id);
  // A registered confidential app (Entra) sends its secret; a CIMD client has none.
  if (settings.client_id === flow.client_id && connector.secret_encrypted) params.client_secret = decrypt(key, connector.secret_encrypted);
  try {
    const tokens = await tokenRequest(fetch, flow.token_endpoint, params, now());
    const credentials: Credentials = { ...tokens, token_endpoint: flow.token_endpoint, client_id: flow.client_id, resource: flow.resource };
    db.prepare(
      `INSERT INTO gateway_accounts (connector_id, person, credentials_encrypted, external_account, connected_at) VALUES (?, ?, ?, NULL, ?)
       ON CONFLICT (connector_id, person) DO UPDATE SET credentials_encrypted = excluded.credentials_encrypted, connected_at = excluded.connected_at`,
    ).run(row!.connector_id, row!.person, encrypt(key, JSON.stringify(credentials)), iso(now()));
    event(db, row!.connector_id, 'connected', row!.person, {}, now());
    return outcome(null);
  } catch (err) {
    return outcome(err instanceof McpError ? err.message : 'The sign-in failed');
  }
}

export function disconnect(db: Database.Database, id: number, person: string, actor: string, now: number): boolean {
  const info = db.prepare('DELETE FROM gateway_accounts WHERE connector_id = ? AND person = ?').run(id, person);
  if (info.changes > 0) event(db, id, 'disconnected', actor, { person }, now);
  return info.changes > 0;
}

/** The token to call with for this person, refreshed when it is about to run out. */
async function tokenFor(deps: GatewayDeps, row: ConnectorRow, person: string): Promise<string | null> {
  const { db, key, now } = deps;
  const settings = settingsOf(row);
  const mode = settings.auth_mode ?? defaultAuthMode(row);
  if (mode === 'none') return null;
  if (mode === 'company') {
    // Checked on every call, not once: the admin can take a person off the list.
    if (!(settings.allowed_people ?? []).includes(person)) fail(403, 'This person may not use the company sign-in of this connector');
    if (!row.secret_encrypted) fail(409, 'The company sign-in has no token');
    return decrypt(key, row.secret_encrypted!);
  }
  const account = db.prepare('SELECT credentials_encrypted FROM gateway_accounts WHERE connector_id = ? AND person = ?').get(row.id, person) as { credentials_encrypted: string } | undefined;
  if (!account) fail(409, 'Connect your own account to this connector first');
  const creds = JSON.parse(decrypt(key, account!.credentials_encrypted)) as Credentials;
  if (creds.expires_at === null || creds.expires_at > now() + 60_000) return creds.access_token;
  if (!creds.refresh_token) fail(409, 'The sign-in ran out — connect your account again');
  return refreshOnce(deps, row, person, account!.credentials_encrypted, creds);
}

/**
 * Refreshes under way, per database: connector and person. Two runs of one
 * person whose sign-in ran out must not both spend the refresh token — a
 * provider that rotates it takes the second use for theft and revokes them all.
 */
const refreshing = new WeakMap<Database.Database, Map<string, Promise<string>>>();

function refreshOnce(deps: GatewayDeps, row: ConnectorRow, person: string, stored: string, creds: Credentials): Promise<string> {
  const open = refreshing.get(deps.db) ?? new Map<string, Promise<string>>();
  refreshing.set(deps.db, open);
  const key = `${row.id} ${person}`;
  const running = open.get(key) ?? refreshAccount(deps, row, person, stored, creds).finally(() => open.delete(key));
  open.set(key, running);
  return running;
}

/** What the sign-in server says when the person has to sign in again (RFC 6749 § 5.2; the rest is Microsoft's). */
const SIGN_IN_AGAIN = new Set(['invalid_grant', 'interaction_required', 'login_required', 'consent_required']);

async function refreshAccount(deps: GatewayDeps, row: ConnectorRow, person: string, stored: string, creds: Credentials): Promise<string> {
  const { db, key, fetch, now } = deps;
  const settings = settingsOf(row);
  const params: Record<string, string> = { grant_type: 'refresh_token', refresh_token: creds.refresh_token!, client_id: creds.client_id };
  if (creds.resource) params.resource = creds.resource;
  if (settings.client_id === creds.client_id && row.secret_encrypted) params.client_secret = decrypt(key, row.secret_encrypted);
  if (isMicrosoft(row)) params.scope = microsoftScope(db, row);
  let fresh;
  try {
    fresh = await tokenRequest(fetch, creds.token_endpoint, params, now());
  } catch (err) {
    event(db, row.id, 'refresh_failed', person, { reason: (err as Error).message.slice(0, 200) }, now());
    // Revoked, or the account was locked: the next run fails too until the person connects again.
    if (err instanceof McpError && err.code !== null && SIGN_IN_AGAIN.has(err.code)) return fail(409, 'The sign-in was revoked or expired — connect your account again');
    // Anything else says nothing about the person's sign-in: it stays, and the next run tries it again.
    return fail(503, `The sign-in could not be renewed just now — try again later. ${(err as Error).message}`.slice(0, 300));
  }
  const next: Credentials = { ...creds, access_token: fresh.access_token, refresh_token: fresh.refresh_token ?? creds.refresh_token, expires_at: fresh.expires_at };
  // Only over the sign-in it came from: the person may have connected anew meanwhile.
  db.prepare('UPDATE gateway_accounts SET credentials_encrypted = ? WHERE connector_id = ? AND person = ? AND credentials_encrypted = ?').run(encrypt(key, JSON.stringify(next)), row.id, person, stored);
  return next.access_token;
}

// ── Discover and approve ─────────────────────────────────────────────────

function browserOffer(): OfferedAction[] {
  return BROWSER_ACTIONS.map((a) => ({ ...a, remote_tool: null, hash: sha256(canonical(a)) }));
}

function webOffer(): OfferedAction[] {
  return WEB_ACTIONS.map((a) => ({ ...a, remote_tool: null, hash: sha256(canonical(a)) }));
}

function graphOffer(): OfferedAction[] {
  return M365_ACTIONS.map(({ scopes: _scopes, ...a }) => ({ ...a, remote_tool: null, hash: sha256(canonical(a)) }));
}

function offerFromTool(tool: RemoteTool): OfferedAction {
  return {
    name: actionName(tool.name),
    title: tool.title ?? tool.name,
    description: (tool.description ?? '').slice(0, 4000),
    input_schema: tool.inputSchema ?? { type: 'object' },
    // Only a tool the server itself marks read-only is offered as `read`.
    access: tool.annotations?.readOnlyHint === true ? 'read' : 'write',
    personal_data: true,
    remote_tool: tool.name,
    hash: toolHash(tool),
  };
}

function workiqOffer(tools: RemoteTool[]): OfferedAction[] {
  const byName = new Map(tools.map((t) => [t.name, t]));
  return M365_ACTIONS.flatMap(({ scopes: _scopes, ...a }) => {
    const mapping = WORKIQ_TEMPLATE.mappings[a.name];
    if (!mapping) return [];
    const remote = byName.get(mapping.tool);
    return [{ ...a, remote_tool: mapping.tool, mapping, hash: remote ? toolHash(remote) : '', missing: !remote }];
  });
}

async function remoteSession(deps: GatewayDeps, row: ConnectorRow, person: string) {
  const url = settingsOf(row).url;
  if (!url) fail(409, 'Enter the server address first');
  const token = await tokenFor(deps, row, person);
  try {
    return await openSession(deps.fetch, url!, token);
  } catch (err) {
    if (err instanceof McpError) return fail(err.status === 401 || err.status === 403 ? 409 : 502, err.status === 401 ? 'The server wants a sign-in — connect an account or set the sign-in' : err.message);
    throw err;
  }
}

/** Read what the connector offers now, for the admin to pick from. */
export async function discover(deps: GatewayDeps, id: number, person: string, actor: string): Promise<OfferedAction[]> {
  const { db, now } = deps;
  const row = loadConnector(db, id);
  if (row.status === 'withdrawn' || row.status === 'requested') fail(409, row.status === 'withdrawn' ? 'The connector was withdrawn' : 'Set the connector up first');
  let offered: OfferedAction[];
  if (row.kind === 'm365_graph') offered = graphOffer();
  else if (row.kind === 'browser') offered = browserOffer();
  else if (row.kind === 'web') {
    // Searching needs a provider and its key; without them only reading is offered.
    const settings = settingsOf(row);
    offered = webOffer().filter((a) => a.name !== 'web_search' || (settings.search_provider !== undefined && row.secret_encrypted !== null));
  } else {
    const session = await remoteSession(deps, row, person);
    const tools = await listTools(deps.fetch, session).catch((err: unknown) => fail(502, err instanceof McpError ? err.message : 'tools/list failed'));
    offered = row.template === 'workiq' ? workiqOffer(tools) : tools.map(offerFromTool);
  }
  db.prepare('UPDATE gateway_connectors SET discovered = ?, discovered_at = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(offered), iso(now()), iso(now()), id);
  event(db, id, 'discovered', actor, { actions: offered.length }, now());
  return offered;
}

/**
 * Pin a version: the picked actions, each with the text the model will read
 * (the admin may shorten or replace it) and its access. A writing tool counts
 * as reading only with `reviewed_read` — classification may get stricter, never
 * looser, without someone saying so.
 */
export function approve(deps: GatewayDeps, id: number, picks: unknown, actor: string) {
  const { db, now } = deps;
  const row = loadConnector(db, id);
  if (row.status === 'withdrawn' || row.status === 'requested') fail(409, row.status === 'withdrawn' ? 'The connector was withdrawn' : 'Set the connector up first');
  if (!row.discovered) fail(409, 'Read the offered actions first (discover)');
  const offered = new Map((JSON.parse(row.discovered!) as OfferedAction[]).map((a) => [a.name, a]));
  if (!Array.isArray(picks) || picks.length === 0) invalid('actions', 'pick at least one action');
  const errors: FieldError[] = [];
  const actions: ApprovedAction[] = [];
  for (const [i, raw] of (picks as unknown[]).entries()) {
    const p = (raw ?? {}) as { name?: unknown; access?: unknown; description?: unknown; reviewed_read?: unknown };
    const offer = typeof p.name === 'string' ? offered.get(p.name) : undefined;
    if (!offer) {
      errors.push({ field: `actions[${i}].name`, message: 'is not offered' });
      continue;
    }
    if (offer.missing) {
      errors.push({ field: `actions[${i}].name`, message: `the server has no tool ${offer.remote_tool}` });
      continue;
    }
    const access = p.access === undefined ? offer.access : p.access;
    if (access !== 'read' && access !== 'write') {
      errors.push({ field: `actions[${i}].access`, message: 'must be read or write' });
      continue;
    }
    if (access === 'read' && offer.access === 'write' && p.reviewed_read !== true) {
      errors.push({ field: `actions[${i}].access`, message: 'the server does not mark this tool read-only — confirm with reviewed_read' });
      continue;
    }
    let description = offer.description;
    if (p.description !== undefined) {
      if (typeof p.description !== 'string' || p.description.trim() === '' || p.description.length > 4000) {
        errors.push({ field: `actions[${i}].description`, message: 'must be 1 to 4000 characters' });
        continue;
      }
      description = p.description.trim();
    }
    if (!NAME_RE.test(offer.name)) {
      errors.push({ field: `actions[${i}].name`, message: 'is not a usable action name' });
      continue;
    }
    actions.push({ ...offer, description, access, ...(access === 'read' && offer.access === 'write' ? { reviewed_read: true } : {}) });
  }
  const settings = settingsOf(row);
  let web: Definition['web'];
  if (row.kind === 'web') {
    web = webRuleOf(settings);
    if (web.rule === 'list' && web.allowed_sites.length === 0) errors.push({ field: 'allowed_sites', message: 'the rule "list" needs at least one website' });
    if (web.with_company_data && web.allowed_sites.length === 0) errors.push({ field: 'allowed_sites', message: 'runs with company data read only listed websites — list at least one' });
    if (actions.some((a) => a.name === 'web_search') && !web.search_provider) errors.push({ field: 'search_provider', message: 'searching needs a provider' });
  }
  let browser: Definition['browser'];
  if (row.kind === 'browser') {
    browser = browserRuleOf(settings);
    if (browser.rule === 'list' && browser.allowed_sites.length === 0) errors.push({ field: 'allowed_sites', message: 'the rule "list" needs at least one website' });
    if (browser.with_company_data && browser.allowed_sites.length === 0) errors.push({ field: 'allowed_sites', message: 'runs with company data open only listed websites — list at least one' });
  }
  if (errors.length > 0) fail(422, 'Validation failed', errors);
  const definition: Definition = {
    url: settings.url ?? null,
    auth_mode: settings.auth_mode ?? defaultAuthMode(row),
    actions: actions.sort((a, b) => a.name.localeCompare(b.name)),
    ...(web ? { web } : {}),
    ...(browser ? { browser } : {}),
  };
  const text = canonical(definition);
  const hash = sha256(text);
  const version = (latestVersion(db, id)?.version ?? 0) + 1;
  db.transaction(() => {
    db.prepare('INSERT INTO gateway_versions (connector_id, version, definition, hash, approved_by, approved_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, version, text, hash, actor, iso(now()));
    db.prepare("UPDATE gateway_connectors SET status = 'active', updated_at = ? WHERE id = ?").run(iso(now()), id);
    event(db, id, 'approved', actor, { version, hash, actions: actions.map((a) => `${a.name}:${a.access}`) }, now());
  })();
  return loadConnector(db, id);
}

// ── What agents may use, and calling it ──────────────────────────────────

export function catalogue(deps: GatewayDeps, person: string | null) {
  const { db } = deps;
  const rows = db.prepare("SELECT * FROM gateway_connectors WHERE status IN ('active','changed') ORDER BY id").all() as ConnectorRow[];
  return rows.flatMap((row) => {
    const version = latestVersion(db, row.id);
    if (!version) return [];
    const settings = settingsOf(row);
    const mode = settings.auth_mode ?? defaultAuthMode(row);
    let ready = row.status === 'active';
    let reason = row.status === 'changed' ? t('The server changed. Its approval is being checked.') : null;
    if (ready && person && mode === 'person' && !db.prepare('SELECT 1 FROM gateway_accounts WHERE connector_id = ? AND person = ?').get(row.id, person)) {
      ready = false;
      reason = t('Your own account is not connected yet.');
    }
    if (ready && person && mode === 'company' && !(settings.allowed_people ?? []).includes(person)) {
      ready = false;
      reason = t('Not approved to use the company’s access.');
    }
    return version.definition.actions.map((a) => ({
      connector_id: row.id,
      connector: row.name,
      kind: row.kind,
      template: row.template,
      version: version.version,
      action: `${row.prefix}.${a.name}`,
      name: a.name,
      title: said(a.title),
      // Only the approved text reaches a model.
      description: a.description,
      input_schema: a.input_schema,
      access: a.access,
      personal_data: a.personal_data,
      auth_mode: mode,
      ready,
      reason,
    }));
  });
}

/** Arguments against the pinned schema: the shapes our schemas and MCP tools use. */
export function checkArguments(schema: Record<string, unknown>, args: unknown): string | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  const a = args as Record<string, unknown>;
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  for (const req of (schema.required ?? []) as string[]) if (a[req] === undefined) return `${req} is required`;
  for (const [k, v] of Object.entries(a)) {
    const p = props[k];
    if (!p) {
      if (schema.additionalProperties === false) return `${k} is not an argument`;
      continue;
    }
    const type = p.type;
    if (type === 'string') {
      if (typeof v !== 'string') return `${k} must be text`;
      if (typeof p.maxLength === 'number' && v.length > p.maxLength) return `${k} is too long`;
      if (typeof p.minLength === 'number' && v.length < p.minLength) return `${k} is too short`;
      if (Array.isArray(p.enum) && !p.enum.includes(v)) return `${k} is not one of the allowed values`;
    } else if (type === 'integer' || type === 'number') {
      if (typeof v !== 'number' || (type === 'integer' && !Number.isInteger(v))) return `${k} must be a number`;
      if (typeof p.minimum === 'number' && v < p.minimum) return `${k} is too small`;
      if (typeof p.maximum === 'number' && v > p.maximum) return `${k} is too large`;
    } else if (type === 'boolean') {
      if (typeof v !== 'boolean') return `${k} must be true or false`;
    } else if (type === 'array') {
      if (!Array.isArray(v)) return `${k} must be a list`;
      if (typeof p.maxItems === 'number' && v.length > p.maxItems) return `${k} has too many entries`;
      if (typeof p.minItems === 'number' && v.length < p.minItems) return `${k} has too few entries`;
    } else if (type === 'object') {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) return `${k} must be an object`;
    }
  }
  return null;
}

export interface CallInput {
  connector_id: number;
  action: string;
  arguments: unknown;
  person: string;
  run_id?: string | null;
  /** The admin's try before approving: against the offered actions, reading only, not counted. */
  test?: boolean;
  /**
   * The caller says the run also reads company data (0815 modules, Microsoft
   * 365). The web connector then reads only listed websites and never
   * searches — or nothing, if its approval does not allow such runs.
   */
  company_data?: boolean;
  /**
   * A writing action is carried out only as a proposal its person approved
   * (docs/AI-AGENTS-PLAN.md invariant 7): the caller names who approved it,
   * and that must be the person it runs for — nobody approves a write into
   * someone else's mailbox.
   */
  approved_by?: string | null;
  /**
   * A write with the same key is carried out once: asked again, a write that
   * went through is answered as done, and one whose outcome nobody knows (no
   * answer came back) is refused with 504 unless `repeat` says that its
   * person checked and wants it sent again.
   */
  idempotency_key?: string | null;
  repeat?: boolean;
  /**
   * The caller's name for the agent the run belongs to (`mod-18:agent-3`):
   * a browser's remembered sign-ins are bound to person + agent + website.
   */
  agent?: string | null;
}

/** The pinned definition no longer matches what would run: lock it until someone approves again. */
function lock(db: Database.Database, row: ConnectorRow, action: string, detail: Record<string, unknown>, now: number): never {
  if (row.status === 'active') db.prepare("UPDATE gateway_connectors SET status = 'changed', updated_at = ? WHERE id = ?").run(iso(now), row.id);
  event(db, row.id, 'blocked', 'system', { action, ...detail }, now);
  return fail(409, `The connector changed since it was approved (${action}) — it waits for the admin's review`);
}

/**
 * Whether a write that failed may have been carried out all the same: no
 * answer, an answer that broke off, or a server error after it was handed
 * over. A refusal (4xx, a tool's own error) is known not to have written.
 */
function outcomeUnknown(err: unknown): boolean {
  if (err instanceof GraphError) return err.status >= 500;
  if (err instanceof McpError) return err.status === 0 || err.status >= 500 || err.unreadable;
  return !(err instanceof DomainError);
}

export async function call(deps: GatewayDeps, input: CallInput): Promise<{ result: unknown; text: string; bytes: number; version: number | null; cost_microcents: number }> {
  const { db, fetch, now } = deps;
  const started = now();
  const row = loadConnector(db, input.connector_id);
  const person = input.person.toLowerCase();
  const log = (ok: boolean, error: string | null, bytes: number) =>
    db
      .prepare('INSERT INTO gateway_calls (connector_id, action, person, run_id, test, ok, error, duration_ms, bytes, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, input.action, person, input.run_id ?? null, input.test ? 1 : 0, ok ? 1 : 0, error, Math.max(0, now() - started), bytes, iso(started));

  let action: ApprovedAction | undefined;
  let versionNo: number | null = null;
  let pinned: Definition | null = null;
  let cost = 0;
  try {
    if (input.test) {
      if (row.status === 'withdrawn' || row.status === 'requested') fail(409, 'Set the connector up first');
      action = row.discovered ? (JSON.parse(row.discovered) as OfferedAction[]).find((a) => a.name === input.action) : undefined;
      if (!action) fail(404, 'Not an offered action — read the offer again');
      if (action!.access !== 'read') fail(409, 'A test call only reads');
    } else {
      if (row.status === 'withdrawn') fail(409, 'The connector was withdrawn');
      if (row.status === 'changed') fail(409, 'The connector changed since it was approved — it waits for the admin’s review');
      if (row.status !== 'active') fail(409, 'The connector is not approved');
      const version = latestVersion(db, row.id);
      action = version?.definition.actions.find((a) => a.name === input.action);
      if (!action) fail(404, 'The action is not approved for this connector');
      versionNo = version!.version;
      pinned = version!.definition;
      // Writes go through proposals their person accepts — never straight from a run.
      if (action!.access === 'write' && (input.approved_by ?? '').toLowerCase() !== person) fail(409, 'A writing action runs only once its person approved it');
      const settings = settingsOf(row);
      if (callsToday(db, row.id, now()) >= (settings.daily_limit ?? defaultDailyLimit(row))) fail(429, 'The daily call limit of this connector is reached');
    }
    const problem = checkArguments(action!.input_schema, input.arguments);
    if (problem) fail(422, 'Validation failed', [{ field: 'arguments', message: problem }]);
    const args = input.arguments as Record<string, unknown>;

    const key = !input.test && action!.access === 'write' && input.idempotency_key ? input.idempotency_key : null;
    const requestHash = key ? sha256(canonical({ action: action!.name, arguments: args })) : '';
    if (key) {
      const prior = db.prepare('SELECT request_hash, state, at FROM gateway_writes WHERE connector_id = ? AND person = ? AND key = ?').get(row.id, person, key) as
        | { request_hash: string; state: string; at: string }
        | undefined;
      if (prior?.state === 'done') {
        if (prior.request_hash !== requestHash) fail(409, `This was already carried out on ${prior.at}, with other arguments`);
        const text = JSON.stringify({ already_done: true, at: prior.at });
        return { result: { already_done: true, at: prior.at }, text, bytes: Buffer.byteLength(text), version: versionNo, cost_microcents: 0 };
      }
      if ((prior?.state === 'unknown' || prior?.state === 'sent') && input.repeat !== true) {
        fail(504, `It was sent on ${prior.at} and no answer came back — it may have been carried out. Check there before sending it again`);
      }
    }
    /** Hand a write over: noted before it leaves, so that a crash in between counts as "unknown", never as "not sent". */
    const writing = async <T>(send: () => Promise<T>): Promise<T> => {
      if (action!.access !== 'write' || input.test) return send();
      const note = (state: string) =>
        key &&
        db
          .prepare(
            `INSERT INTO gateway_writes (connector_id, person, key, request_hash, state, at) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (connector_id, person, key) DO UPDATE SET request_hash = excluded.request_hash, state = excluded.state, at = excluded.at`,
          )
          .run(row.id, person, key, requestHash, state, iso(now()));
      note('sent');
      try {
        const sent = await send();
        note('done');
        return sent;
      } catch (err) {
        const unknown = outcomeUnknown(err);
        note(unknown ? 'unknown' : 'refused');
        if (unknown) fail(504, `No answer from ${row.name} — it may have been carried out (${(err as Error).message.slice(0, 200)})`);
        throw err;
      }
    };

    let result: unknown;
    if (row.kind === 'browser') {
      const builtIn = browserOffer().find((a) => a.name === action!.name);
      if (!input.test && (!builtIn || builtIn.hash !== action!.hash)) lock(db, row, action!.name, { reason: 'pack changed' }, now());
      const rule = input.test ? browserRuleOf(settingsOf(row)) : pinned!.browser!;
      const companyData = input.company_data === true;
      if (companyData && !rule.with_company_data) fail(409, 'The browser connector is not approved for runs that also read company data');
      result = await browserAct(
        db,
        deps.browser ?? null,
        // The admin's tries share a browser of their own, closed by PS-13 after its time.
        { connectorId: row.id, person, runId: input.test ? `admin-test:${person}` : (input.run_id ?? null), agent: input.test ? null : (input.agent ?? null), action: action!.name, args, rule, companyData, reopen: input.test === true },
        iso(now()),
      );
    } else if (row.kind === 'web') {
      const builtIn = webOffer().find((a) => a.name === action!.name);
      if (!input.test && (!builtIn || builtIn.hash !== action!.hash)) lock(db, row, action!.name, { reason: 'pack changed' }, now());
      const settings = settingsOf(row);
      // A run goes by the rule that was approved; the admin's try by the one being set up.
      const rule = input.test ? webRuleOf(settings) : pinned!.web!;
      const companyData = input.company_data === true || (await runSignedIn(db, deps.browser ?? null, person, input.run_id ?? null));
      const refused = webRefusal(action!.name, rule, companyData);
      if (refused) fail(409, refused);
      if (action!.name === 'web_search') {
        if (!rule.search_provider || !row.secret_encrypted) fail(409, 'No search provider is set up');
        result = await webSearch(fetch, rule.search_provider!, decrypt(deps.key, row.secret_encrypted!), args as { query: string; count?: number }, rule);
        cost = settings.search_price_microcents ?? DEFAULT_SEARCH_PRICE_MICROCENTS;
      } else {
        result = await webRead(fetch, args.url as string, rule, companyData);
      }
    } else if (row.kind === 'm365_graph') {
      // The pack ships with this service: an update that changes an approved action's definition locks it too.
      const builtIn = graphOffer().find((a) => a.name === action!.name);
      if (!builtIn || builtIn.hash !== action!.hash) lock(db, row, action!.name, { reason: 'pack changed' }, now());
      const token = await tokenFor(deps, row, person);
      result = await writing(() => runGraphAction(fetch, token!, action!.name, args)).catch((err: unknown) => {
        if (err instanceof GraphError) return fail(err.status === 401 ? 409 : 502, err.message);
        throw err;
      });
    } else {
      const session = await remoteSession(deps, row, person);
      const tools = await listTools(fetch, session).catch((err: unknown) => fail(502, err instanceof McpError ? err.message : 'tools/list failed'));
      const remote = tools.find((t) => t.name === action!.remote_tool);
      // Checked on every call: a definition changed after approval is not used once.
      if (!remote || toolHash(remote) !== action!.hash) {
        if (input.test) fail(409, 'The server changed this tool since it was read — read the offer again');
        lock(db, row, action!.name, { remote_tool: action!.remote_tool, found: remote ? toolHash(remote) : null, approved: action!.hash }, now());
      }
      const remoteArgs = action!.mapping ? (fillTemplate(action!.mapping.args, args) as Record<string, unknown>) : args;
      const answer = await writing(async () => {
        const said = await callTool(fetch, session, action!.remote_tool!, remoteArgs);
        if (said.isError === true) fail(502, `The server reported an error: ${resultText(said).slice(0, 300)}`);
        return said;
      }).catch((err: unknown) => {
        if (err instanceof DomainError) throw err;
        return fail(502, err instanceof McpError ? err.message : 'tools/call failed');
      });
      result = answer.structuredContent !== undefined ? answer.structuredContent : { text: resultText(answer) };
    }
    let text = JSON.stringify(result);
    if (text.length > MAX_RESULT) {
      text = text.slice(0, MAX_RESULT);
      result = { truncated: true, text };
    }
    log(true, null, Buffer.byteLength(text));
    return { result, text, bytes: Buffer.byteLength(text), version: versionNo, cost_microcents: input.test ? 0 : cost };
  } catch (err) {
    log(false, (err as Error).message.slice(0, 300), 0);
    throw err;
  }
}

export function listCalls(db: Database.Database, filter: { connector_id?: number | null; person?: string | null; run_id?: string | null }, limit: number, offset: number) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.connector_id) (where.push('connector_id = ?'), params.push(filter.connector_id));
  if (filter.person) (where.push('person = ?'), params.push(filter.person.toLowerCase()));
  if (filter.run_id) (where.push('run_id = ?'), params.push(filter.run_id));
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT * FROM gateway_calls ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as Record<string, unknown>[];
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM gateway_calls ${clause}`).get(...params) as { n: number }).n;
  return { calls: rows.map((r) => ({ ...r, ok: r.ok === 1, test: r.test === 1 })), total };
}
