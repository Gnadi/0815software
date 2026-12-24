import type Database from 'better-sqlite3';
import { assertStillKept, contentUntil, NOT_KEPT } from './retention.js';
import {
  isConnectionKind,
  isTier,
  type ApprovedModel,
  type Routing,
  type Tier,
  type FieldError,
  type ConnectionKind,
  type ModelChatResponse,
  type ModelConnection,
  type StopReason,
  type ToolCall,
  type ToolChoice,
  type ToolSpec,
  type WireMessage,
} from '../shared/types.js';
import { nowIso } from './auth.js';
import type { ChatConfig } from './chat.js';
import { decrypt, encrypt } from './crypto.js';
import { checkEgressTarget, egressFetch, type EgressPolicy, type ResolveHost } from './egress.js';
import { DomainError, fail, failValidation } from './errors.js';
import { assertSameRequest, hashOf } from './idempotency.js';
import { DEFAULT_PROVIDER_TIMEOUT_MS, timedFetch, type FetchLike } from './providers/index.js';
import { complete, listVendorModels, localCatalogue, ProviderError, type Endpoint, type VendorModel } from './providers/wire.js';
import { withRetry } from './retry-fetch.js';
import { schemaProblem, validate, type Schema } from './schema.js';

/**
 * Model connections and the models the admin approved on them.
 *
 * Before this, a model was an environment variable: one key per vendor for
 * the whole installation, changed only by a restart, and a vendor that was
 * not configured fell back to the mock without a word. A caller that named
 * Claude could get a mock answer and never know. Now:
 *
 *  - A **connection** is a vendor endpoint with its key, stored encrypted.
 *    Only the admin makes one. The old variables still work: at start each
 *    becomes a connection (`source: env`) whose key stays in the environment.
 *  - An **approved model** is what callers may use, with a price, a monthly
 *    budget and whether it may receive personal data. Only the admin approves.
 *  - A call names an approved model by id and **never falls back**: a
 *    vendor that fails is a 502 with its reason, a spent budget a 409.
 *
 * PS-04 stays module-agnostic: it names no module and calls none. The tool
 * loop runs in the caller.
 */

export interface ModelsContext {
  db: Database.Database;
  chat: ChatConfig;
  encryptionKey: Buffer;
  egress: EgressPolicy;
  /** Injected in tests; otherwise env connections use plain fetch, admin ones the egress-pinned fetch. */
  fetchImpl?: FetchLike;
  resolveHost?: ResolveHost;
  now: () => number;
}

interface ConnectionRow {
  id: number;
  kind: string;
  name: string;
  base_url: string | null;
  key_enc: string | null;
  key_hint: string | null;
  env_key: string | null;
  disabled: number;
  created_at: string;
  created_by: string;
}

interface ModelRow {
  id: number;
  connection_id: number;
  model: string;
  label: string;
  supports_tools: number;
  supports_vision: number;
  context_tokens: number | null;
  input_cents_per_mtok: number;
  output_cents_per_mtok: number;
  monthly_budget_cents: number | null;
  personal_data: number;
  withdrawn_at: string | null;
  tier: string | null;
  tier_rank: number;
  think: number | null;
  created_at: string;
  created_by: string;
}

/** Kinds whose vendor cannot be reached without a key. */
const NEEDS_KEY: ReadonlySet<ConnectionKind> = new Set(['anthropic', 'openai', 'gemini']);
/** Kinds with no fixed address: the admin names one. */
const NEEDS_URL: ReadonlySet<ConnectionKind> = new Set(['openai-compatible', 'ollama']);
const MAX_PRICE = 10_000_000; // cents per million tokens — €100,000; anything above is a typo

// ── Change log ──────────────────────────────────────────────────────────────

function record(ctx: ModelsContext, actor: string, action: string, subject: string, detail: Record<string, unknown>): void {
  ctx.db
    .prepare('INSERT INTO model_changes (at, actor, action, subject, detail) VALUES (?, ?, ?, ?, ?)')
    .run(nowIso(ctx.now()), actor, action, subject, JSON.stringify(detail));
}

export function listChanges(db: Database.Database, limit: number, offset: number) {
  const rows = db.prepare('SELECT * FROM model_changes ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset) as {
    id: number;
    at: string;
    actor: string;
    action: string;
    subject: string;
    detail: string;
  }[];
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM model_changes').get() as { n: number };
  return { changes: rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) as unknown })), total: n, limit, offset };
}

// ── Environment connections ─────────────────────────────────────────────────

interface EnvEntry {
  envKey: string;
  kind: ConnectionKind;
  name: string;
  baseUrl: string | null;
  apiKey: string | null;
  /** The model the variable named — approved with the connection so nothing breaks. */
  model: string;
}

function envEntries(chat: ChatConfig): EnvEntry[] {
  const out: EnvEntry[] = [];
  if (chat.anthropicApiKey) out.push({ envKey: 'anthropic', kind: 'anthropic', name: 'Anthropic (ANTHROPIC_API_KEY)', baseUrl: null, apiKey: chat.anthropicApiKey, model: chat.anthropicModel });
  if (chat.openaiApiKey) out.push({ envKey: 'openai', kind: 'openai', name: 'OpenAI (OPENAI_API_KEY)', baseUrl: null, apiKey: chat.openaiApiKey, model: chat.openaiModel });
  if (chat.geminiApiKey) out.push({ envKey: 'gemini', kind: 'gemini', name: 'Gemini (GEMINI_API_KEY)', baseUrl: null, apiKey: chat.geminiApiKey, model: chat.geminiModel });
  if (chat.ollamaBaseUrl) out.push({ envKey: 'ollama', kind: 'ollama', name: 'Ollama (OLLAMA_BASE_URL)', baseUrl: chat.ollamaBaseUrl, apiKey: null, model: chat.ollamaModel });
  if (chat.kimiApiKey) out.push({ envKey: 'kimi', kind: 'openai-compatible', name: 'Kimi (KIMI_API_KEY)', baseUrl: chat.kimiBaseUrl, apiKey: chat.kimiApiKey, model: chat.kimiModel });
  if (chat.localModelsUrl) out.push({ envKey: 'local', kind: 'local', name: 'Local models (PS-14)', baseUrl: chat.localModelsUrl, apiKey: chat.localModelsToken ?? null, model: '' });
  return out;
}

/**
 * Turn each configured vendor variable into a connection, once. Its model is
 * not approved here: approving — with a price and whether it may see personal
 * data — is the admin's decision, and the env variables keep working through
 * the old `provider` field meanwhile.
 */
export function syncEnvConnections(ctx: ModelsContext): void {
  for (const e of envEntries(ctx.chat)) {
    const existing = ctx.db.prepare('SELECT id FROM model_connections WHERE env_key = ?').get(e.envKey);
    if (existing) {
      ctx.db.prepare('UPDATE model_connections SET base_url = ?, key_hint = ? WHERE env_key = ?').run(e.baseUrl, hint(e.apiKey), e.envKey);
      continue;
    }
    // A name an admin already used for one of their own keeps theirs; the env one gets a suffix.
    const taken = ctx.db.prepare('SELECT 1 FROM model_connections WHERE name = ?').get(e.name);
    const info = ctx.db
      .prepare(
        `INSERT INTO model_connections (kind, name, base_url, key_enc, key_hint, env_key, created_at, created_by)
         VALUES (?, ?, ?, NULL, ?, ?, ?, 'environment')`,
      )
      .run(e.kind, taken ? `${e.name} · env` : e.name, e.baseUrl, hint(e.apiKey), e.envKey, nowIso(ctx.now()));
    record(ctx, 'environment', 'connection.created', `connection:${info.lastInsertRowid}`, { kind: e.kind, source: 'env', suggested_model: e.model });
  }
}

function hint(key: string | null): string | null {
  return key ? key.slice(-4) : null;
}

// ── Reading ─────────────────────────────────────────────────────────────────

function connectionRow(db: Database.Database, id: number): ConnectionRow | undefined {
  return db.prepare('SELECT * FROM model_connections WHERE id = ?').get(id) as ConnectionRow | undefined;
}

function envEntry(ctx: ModelsContext, row: ConnectionRow): EnvEntry | undefined {
  return row.env_key ? envEntries(ctx.chat).find((e) => e.envKey === row.env_key) : undefined;
}

/** Whether a connection can be called right now — false for a vanished env variable. */
function reachable(ctx: ModelsContext, row: ConnectionRow): boolean {
  return row.env_key ? envEntry(ctx, row) !== undefined : true;
}

function viewConnection(ctx: ModelsContext, row: ConnectionRow): ModelConnection {
  return {
    id: row.id,
    kind: row.kind as ConnectionKind,
    name: row.name,
    base_url: row.base_url,
    key: { set: row.key_hint !== null, ends_with: row.key_hint },
    source: row.env_key ? 'env' : 'admin',
    available: reachable(ctx, row) && row.disabled === 0,
    disabled: row.disabled === 1,
    created_at: row.created_at,
    created_by: row.created_by,
  };
}

export function listConnections(ctx: ModelsContext): ModelConnection[] {
  const rows = ctx.db.prepare('SELECT * FROM model_connections ORDER BY name').all() as ConnectionRow[];
  return rows.map((r) => viewConnection(ctx, r));
}

function endpointOf(ctx: ModelsContext, row: ConnectionRow): Endpoint {
  if (row.env_key) {
    const e = envEntry(ctx, row);
    if (!e) fail(409, `The variable behind "${row.name}" is no longer set`);
    return { kind: e.kind, baseUrl: e.baseUrl, apiKey: e.apiKey };
  }
  return { kind: row.kind as ConnectionKind, baseUrl: row.base_url, apiKey: row.key_enc ? decrypt(ctx.encryptionKey, row.key_enc) : null };
}

/**
 * Env connections were configured by the operator in the deployment and go
 * out as before. A URL an admin typed into the API is the classic SSRF
 * position — "can configure a URL" turned into "can reach the private
 * network" — so it goes through the egress-pinned fetch; a model server in
 * the company network needs its host in EGRESS_ALLOW_HOSTS.
 */
function fetchFor(ctx: ModelsContext, row: ConnectionRow): FetchLike {
  if (ctx.fetchImpl) return ctx.fetchImpl;
  const timeoutMs = ctx.chat.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  if (row.env_key || row.kind === 'mock') return withRetry(timedFetch(timeoutMs), { repeatable: true });
  const send = egressFetch(ctx.egress, ctx.resolveHost);
  return withRetry(async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const res = await send(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.ok, status: res.status, json: async () => JSON.parse(res.body.toString('utf8')) as unknown };
  }, { repeatable: true });
}

function spentMicrocents(db: Database.Database, modelId: number, now: number): number {
  const d = new Date(now);
  const monthStart = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01T00:00:00Z`;
  const { s } = db
    .prepare('SELECT COALESCE(SUM(cost_microcents), 0) AS s FROM completions WHERE approved_model_id = ? AND created_at >= ?')
    .get(modelId, monthStart) as { s: number };
  return s;
}

function viewModel(ctx: ModelsContext, row: ModelRow, conn: ConnectionRow): ApprovedModel {
  return {
    id: row.id,
    connection_id: row.connection_id,
    connection_name: conn.name,
    kind: conn.kind as ConnectionKind,
    model: row.model,
    label: row.label,
    supports_tools: row.supports_tools === 1,
    supports_vision: row.supports_vision === 1,
    context_tokens: row.context_tokens,
    input_cents_per_mtok: row.input_cents_per_mtok,
    output_cents_per_mtok: row.output_cents_per_mtok,
    monthly_budget_cents: row.monthly_budget_cents,
    personal_data: row.personal_data === 1,
    spent_this_month_cents: Math.ceil(spentMicrocents(ctx.db, row.id, ctx.now()) / 1_000_000),
    withdrawn: row.withdrawn_at !== null,
    tier: isTier(row.tier) ? row.tier : null,
    tier_rank: row.tier_rank,
    think: row.think === null ? null : row.think === 1,
    created_at: row.created_at,
    created_by: row.created_by,
  };
}

/**
 * Approved models. `usableOnly` is what callers see — withdrawn ones, and
 * those on a disabled or vanished connection, are not offered at all.
 */
export function listModels(ctx: ModelsContext, usableOnly: boolean): ApprovedModel[] {
  const rows = ctx.db.prepare('SELECT * FROM approved_models ORDER BY label, id').all() as ModelRow[];
  const out: ApprovedModel[] = [];
  for (const row of rows) {
    const conn = connectionRow(ctx.db, row.connection_id)!;
    if (usableOnly && (row.withdrawn_at !== null || conn.disabled === 1 || !reachable(ctx, conn))) continue;
    out.push(viewModel(ctx, row, conn));
  }
  return out;
}

export async function vendorModels(ctx: ModelsContext, connectionId: number): Promise<VendorModel[]> {
  const row = connectionRow(ctx.db, connectionId);
  if (!row) fail(404, 'Connection not found');
  try {
    return await listVendorModels(endpointOf(ctx, row), fetchFor(ctx, row));
  } catch (err) {
    throw unreachable(err);
  }
}

// ── Admin writes ────────────────────────────────────────────────────────────

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : undefined);

async function checkBaseUrl(ctx: ModelsContext, raw: string, errors: FieldError[]): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    errors.push({ field: 'base_url', message: 'is not a URL' });
    return;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') errors.push({ field: 'base_url', message: 'must be http or https' });
  if (url.username || url.password) errors.push({ field: 'base_url', message: 'must not carry credentials — use api_key' });
  const verdict = await checkEgressTarget(raw, ctx.egress, ctx.resolveHost);
  if (!verdict.allowed && ctx.egress.mode === 'block') {
    errors.push({ field: 'base_url', message: `${verdict.reason}; a model server in the company network needs its host in EGRESS_ALLOW_HOSTS` });
  }
}

export async function createConnection(ctx: ModelsContext, actor: string, b: Record<string, unknown>): Promise<ModelConnection> {
  const errors: FieldError[] = [];
  const kind = b.kind;
  if (!isConnectionKind(kind)) errors.push({ field: 'kind', message: `must be one of anthropic, openai, gemini, ollama, openai-compatible, local, mock` });
  const name = str(b.name);
  if (!name || name.length > 80) errors.push({ field: 'name', message: 'is required, at most 80 characters' });
  const baseUrl = str(b.base_url) || null;
  const apiKey = typeof b.api_key === 'string' && b.api_key.trim() !== '' ? b.api_key.trim() : null;
  if (isConnectionKind(kind)) {
    if (NEEDS_URL.has(kind) && !baseUrl) errors.push({ field: 'base_url', message: `is required for ${kind}` });
    if (NEEDS_KEY.has(kind) && !apiKey) errors.push({ field: 'api_key', message: `is required for ${kind}` });
    if (kind === 'mock' && (apiKey || baseUrl)) errors.push({ field: 'kind', message: 'mock takes no key and no URL' });
    // PS-14 is part of the stack: its address and token come from the
    // deployment (LOCAL_MODELS_URL), not from a form an admin fills in.
    if (kind === 'local') errors.push({ field: 'kind', message: 'local models come from LOCAL_MODELS_URL, set when the stack is provisioned' });
  }
  if (apiKey && apiKey.length > 4096) errors.push({ field: 'api_key', message: 'is too long' });
  if (baseUrl) await checkBaseUrl(ctx, baseUrl, errors);
  if (errors.length) failValidation(errors);
  if (ctx.db.prepare('SELECT 1 FROM model_connections WHERE name = ?').get(name)) fail(409, 'A connection with this name exists');
  const info = ctx.db
    .prepare(
      `INSERT INTO model_connections (kind, name, base_url, key_enc, key_hint, env_key, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(kind, name, baseUrl, apiKey ? encrypt(ctx.encryptionKey, apiKey) : null, hint(apiKey), nowIso(ctx.now()), actor);
  const id = Number(info.lastInsertRowid);
  record(ctx, actor, 'connection.created', `connection:${id}`, { kind, name, base_url: baseUrl, key_set: apiKey !== null });
  return viewConnection(ctx, connectionRow(ctx.db, id)!);
}

export async function updateConnection(ctx: ModelsContext, actor: string, id: number, b: Record<string, unknown>): Promise<ModelConnection> {
  const row = connectionRow(ctx.db, id);
  if (!row) fail(404, 'Connection not found');
  const errors: FieldError[] = [];
  const changes: Record<string, unknown> = {};
  if (row.env_key && ['name', 'base_url', 'api_key'].some((k) => k in b)) {
    fail(409, 'This connection comes from the environment — change the variable and restart, or disable it here');
  }
  let name = row.name;
  let baseUrl = row.base_url;
  let keyEnc = row.key_enc;
  let keyHint = row.key_hint;
  let disabled = row.disabled;
  if ('name' in b) {
    const n = str(b.name);
    if (!n || n.length > 80) errors.push({ field: 'name', message: 'is required, at most 80 characters' });
    else if (n !== row.name && ctx.db.prepare('SELECT 1 FROM model_connections WHERE name = ?').get(n)) fail(409, 'A connection with this name exists');
    else ((name = n), (changes.name = n));
  }
  if ('base_url' in b) {
    const u = str(b.base_url) || null;
    if (!u && NEEDS_URL.has(row.kind as ConnectionKind)) errors.push({ field: 'base_url', message: `is required for ${row.kind}` });
    if (u) await checkBaseUrl(ctx, u, errors);
    baseUrl = u;
    changes.base_url = u;
  }
  if ('api_key' in b) {
    const k = typeof b.api_key === 'string' && b.api_key.trim() !== '' ? b.api_key.trim() : null;
    if (!k && NEEDS_KEY.has(row.kind as ConnectionKind)) errors.push({ field: 'api_key', message: `is required for ${row.kind}` });
    keyEnc = k ? encrypt(ctx.encryptionKey, k) : null;
    keyHint = hint(k);
    changes.key_set = k !== null; // that it changed, never the key
  }
  if ('disabled' in b) {
    if (typeof b.disabled !== 'boolean') errors.push({ field: 'disabled', message: 'must be true or false' });
    else ((disabled = b.disabled ? 1 : 0), (changes.disabled = b.disabled));
  }
  if (errors.length) failValidation(errors);
  ctx.db
    .prepare('UPDATE model_connections SET name = ?, base_url = ?, key_enc = ?, key_hint = ?, disabled = ? WHERE id = ?')
    .run(name, baseUrl, keyEnc, keyHint, disabled, id);
  record(ctx, actor, 'connection.changed', `connection:${id}`, changes);
  return viewConnection(ctx, connectionRow(ctx.db, id)!);
}

interface ModelFields {
  label?: string;
  supports_tools?: number;
  supports_vision?: number;
  context_tokens?: number | null;
  input_cents_per_mtok?: number;
  output_cents_per_mtok?: number;
  monthly_budget_cents?: number | null;
  personal_data?: number;
  tier?: string | null;
  tier_rank?: number;
  think?: number | null;
}

function modelFields(b: Record<string, unknown>, errors: FieldError[], creating: boolean): ModelFields {
  const out: ModelFields = {};
  if (creating || 'label' in b) {
    const label = str(b.label);
    if (!label || label.length > 80) errors.push({ field: 'label', message: 'is required, at most 80 characters' });
    else out.label = label;
  }
  for (const flag of ['supports_tools', 'supports_vision', 'personal_data'] as const) {
    if (!(flag in b)) {
      if (creating) out[flag] = 0;
      continue;
    }
    if (typeof b[flag] !== 'boolean') errors.push({ field: flag, message: 'must be true or false' });
    else out[flag] = b[flag] ? 1 : 0;
  }
  const int = (field: 'context_tokens' | 'input_cents_per_mtok' | 'output_cents_per_mtok' | 'monthly_budget_cents', max: number, nullable: boolean) => {
    if (!(field in b)) {
      if (creating) (out as Record<string, unknown>)[field] = nullable ? null : 0;
      return;
    }
    const v = b[field];
    if (v === null && nullable) (out as Record<string, unknown>)[field] = null;
    else if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max) (out as Record<string, unknown>)[field] = v;
    else errors.push({ field, message: `must be a whole number from 0 to ${max}${nullable ? ', or null' : ''}` });
  };
  int('context_tokens', 100_000_000, true);
  int('input_cents_per_mtok', MAX_PRICE, false);
  int('output_cents_per_mtok', MAX_PRICE, false);
  int('monthly_budget_cents', 1_000_000_000, true);
  if ('tier' in b) {
    if (b.tier === null || isTier(b.tier)) out.tier = b.tier as Tier | null;
    else errors.push({ field: 'tier', message: 'must be small, medium, large or null' });
  } else if (creating) out.tier = null;
  if ('tier_rank' in b) {
    const r = b.tier_rank;
    if (typeof r === 'number' && Number.isInteger(r) && r >= 0 && r <= 10_000) out.tier_rank = r;
    else errors.push({ field: 'tier_rank', message: 'must be a whole number from 0 to 10000' });
  } else if (creating) out.tier_rank = 100;
  if ('think' in b) {
    if (b.think === null) out.think = null;
    else if (typeof b.think === 'boolean') out.think = b.think ? 1 : 0;
    else errors.push({ field: 'think', message: 'must be true, false or null' });
  } else if (creating) out.think = null;
  return out;
}

export function approveModel(ctx: ModelsContext, actor: string, b: Record<string, unknown>): ApprovedModel {
  const errors: FieldError[] = [];
  const connectionId = b.connection_id;
  const conn = typeof connectionId === 'number' && Number.isInteger(connectionId) ? connectionRow(ctx.db, connectionId) : undefined;
  if (!conn) errors.push({ field: 'connection_id', message: 'is not a connection' });
  const model = str(b.model);
  if (!model || model.length > 200) errors.push({ field: 'model', message: 'is required, at most 200 characters' });
  const fields = modelFields(b, errors, true);
  if (errors.length) failValidation(errors);
  if (ctx.db.prepare('SELECT 1 FROM approved_models WHERE connection_id = ? AND model = ?').get(conn!.id, model)) {
    fail(409, 'This model is already approved on this connection — change it instead');
  }
  const info = ctx.db
    .prepare(
      `INSERT INTO approved_models
         (connection_id, model, label, supports_tools, supports_vision, context_tokens, input_cents_per_mtok,
          output_cents_per_mtok, monthly_budget_cents, personal_data, tier, tier_rank, think, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      conn!.id,
      model,
      fields.label,
      fields.supports_tools,
      fields.supports_vision,
      fields.context_tokens,
      fields.input_cents_per_mtok,
      fields.output_cents_per_mtok,
      fields.monthly_budget_cents,
      fields.personal_data,
      fields.tier,
      fields.tier_rank,
      fields.think,
      nowIso(ctx.now()),
      actor,
    );
  const id = Number(info.lastInsertRowid);
  record(ctx, actor, 'model.approved', `model:${id}`, { connection_id: conn!.id, model, ...fields });
  return viewModel(ctx, ctx.db.prepare('SELECT * FROM approved_models WHERE id = ?').get(id) as ModelRow, conn!);
}

export function updateModel(ctx: ModelsContext, actor: string, id: number, b: Record<string, unknown>): ApprovedModel {
  const row = ctx.db.prepare('SELECT * FROM approved_models WHERE id = ?').get(id) as ModelRow | undefined;
  if (!row) fail(404, 'Model not found');
  const errors: FieldError[] = [];
  const fields = modelFields(b, errors, false) as Record<string, unknown>;
  let withdrawnAt = row.withdrawn_at;
  if ('withdrawn' in b) {
    if (typeof b.withdrawn !== 'boolean') errors.push({ field: 'withdrawn', message: 'must be true or false' });
    else withdrawnAt = b.withdrawn ? (row.withdrawn_at ?? nowIso(ctx.now())) : null;
  }
  if (errors.length) failValidation(errors);
  const next = { ...row, ...fields, withdrawn_at: withdrawnAt } as ModelRow;
  ctx.db
    .prepare(
      `UPDATE approved_models SET label = ?, supports_tools = ?, supports_vision = ?, context_tokens = ?, input_cents_per_mtok = ?,
         output_cents_per_mtok = ?, monthly_budget_cents = ?, personal_data = ?, tier = ?, tier_rank = ?, think = ?, withdrawn_at = ? WHERE id = ?`,
    )
    .run(
      next.label,
      next.supports_tools,
      next.supports_vision,
      next.context_tokens,
      next.input_cents_per_mtok,
      next.output_cents_per_mtok,
      next.monthly_budget_cents,
      next.personal_data,
      next.tier,
      next.tier_rank,
      next.think,
      next.withdrawn_at,
      id,
    );
  const detail = { ...fields, ...('withdrawn' in b ? { withdrawn: b.withdrawn } : {}) };
  record(ctx, actor, 'model.changed', `model:${id}`, detail);
  return viewModel(ctx, next, connectionRow(ctx.db, row.connection_id)!);
}

// ── Calling an approved model ───────────────────────────────────────────────

function unreachable(err: unknown): DomainError {
  if (err instanceof DomainError) return err;
  const reason = err instanceof ProviderError ? err.message : `The model could not be reached: ${(err as Error).message ?? String(err)}`;
  return new DomainError(502, reason);
}

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

function readMessages(raw: unknown, errors: FieldError[]): WireMessage[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 500) {
    errors.push({ field: 'messages', message: 'must be a list of 1 to 500 messages' });
    return [];
  }
  const out: WireMessage[] = [];
  raw.forEach((m: unknown, i) => {
    const field = `messages[${i}]`;
    const o = (m ?? {}) as Record<string, unknown>;
    if (typeof o.content !== 'string') return void errors.push({ field, message: 'content must be text' });
    if (o.role === 'system' || o.role === 'user') return void out.push({ role: o.role, content: o.content });
    if (o.role === 'tool') {
      if (typeof o.tool_call_id !== 'string' || o.tool_call_id === '') return void errors.push({ field, message: 'a tool result needs tool_call_id' });
      return void out.push({ role: 'tool', tool_call_id: o.tool_call_id, content: o.content });
    }
    if (o.role === 'assistant') {
      const calls: ToolCall[] = [];
      if (o.tool_calls !== undefined) {
        if (!Array.isArray(o.tool_calls)) return void errors.push({ field, message: 'tool_calls must be a list' });
        for (const c of o.tool_calls as Record<string, unknown>[]) {
          if (typeof c?.id !== 'string' || typeof c.name !== 'string' || typeof c.arguments !== 'object' || c.arguments === null) {
            return void errors.push({ field, message: 'each tool call needs id, name and arguments' });
          }
          calls.push({ id: c.id, name: c.name, arguments: c.arguments as Record<string, unknown> });
        }
      }
      return void out.push(calls.length ? { role: 'assistant', content: o.content, tool_calls: calls } : { role: 'assistant', content: o.content });
    }
    errors.push({ field, message: 'role must be system, user, assistant or tool' });
  });
  return out;
}

function readTools(raw: unknown, errors: FieldError[]): ToolSpec[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 128) {
    errors.push({ field: 'tools', message: 'must be a list of at most 128 tools' });
    return undefined;
  }
  const names = new Set<string>();
  return raw.map((t: unknown, i) => {
    const o = (t ?? {}) as Record<string, unknown>;
    const field = `tools[${i}]`;
    if (typeof o.name !== 'string' || !TOOL_NAME.test(o.name)) errors.push({ field, message: 'name: letters, digits, _ and -, at most 64' });
    else if (names.has(o.name)) errors.push({ field, message: `name "${o.name}" is used twice` });
    else names.add(o.name);
    if (typeof o.description !== 'string' || o.description.length > 4000) errors.push({ field, message: 'description: text, at most 4000 characters' });
    const problem = schemaProblem(o.input_schema);
    if (problem) errors.push({ field: `${field}.input_schema`, message: problem });
    else if ((o.input_schema as Schema).type !== 'object') errors.push({ field: `${field}.input_schema`, message: 'type must be "object"' });
    return { name: o.name as string, description: o.description as string, input_schema: o.input_schema as Schema };
  });
}

function readToolChoice(raw: unknown, tools: ToolSpec[] | undefined, errors: FieldError[]): ToolChoice | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'auto' || raw === 'none' || raw === 'required') return raw;
  const name = (raw as { name?: unknown } | null)?.name;
  if (typeof name === 'string' && tools?.some((t) => t.name === name)) return { name };
  errors.push({ field: 'tool_choice', message: 'must be auto, none, required or { name } of a tool sent' });
  return undefined;
}

/** A model may wrap JSON in a Markdown fence; the content is what counts. */
function parseAnswer(text: string): unknown {
  const fenced = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(text);
  return JSON.parse(fenced ? fenced[1]! : text) as unknown;
}

interface CompletionRow {
  id: number;
  caller: string | null;
  request_hash: string | null;
  content_erased_at: string | null;
  approved_model_id: number;
  provider: string;
  model: string;
  response: string;
  prompt_tokens: number;
  completion_tokens: number;
  cost_microcents: number;
  tool_calls: string | null;
  stop_reason: string | null;
}

function replay(row: CompletionRow, schema: Schema | undefined): ModelChatResponse {
  assertStillKept(row);
  return {
    id: row.id,
    model_id: row.approved_model_id,
    provider: row.provider as ConnectionKind,
    model: row.model,
    text: row.response,
    tool_calls: row.tool_calls ? (JSON.parse(row.tool_calls) as ToolCall[]) : [],
    stop_reason: (row.stop_reason ?? 'end') as StopReason,
    ...(schema ? { json: parseAnswer(row.response) } : {}),
    usage: { prompt_tokens: row.prompt_tokens, completion_tokens: row.completion_tokens },
    cost_microcents: row.cost_microcents,
  };
}

/**
 * Approve the models PS-14 holds, as they appear. A local model is approved
 * by its own nature: it costs nothing per call and nothing it reads leaves
 * the server, so price 0 and personal data allowed; its class comes from
 * PS-14's catalogue, and it goes before every model the admin approved in
 * the same class (tier_rank 10+), so free is where a call by class starts.
 * The admin can reorder, withdraw or change any of that, and a model once
 * approved is never approved again behind their back.
 */
export async function syncLocalModels(ctx: ModelsContext): Promise<number> {
  const conn = ctx.db.prepare("SELECT * FROM model_connections WHERE env_key = 'local'").get() as ConnectionRow | undefined;
  if (!conn || conn.disabled === 1 || !reachable(ctx, conn)) return 0;
  const endpoint = endpointOf(ctx, conn);
  const res = await fetchFor(ctx, conn)(`${endpoint.baseUrl}/api/models`, { method: 'GET', headers: endpoint.apiKey ? { 'x-service-token': endpoint.apiKey } : {} });
  if (!res.ok) throw new ProviderError(res.status, `The local models (PS-14) answered HTTP ${res.status}`);
  let added = 0;
  localCatalogue(await res.json()).forEach((m, i) => {
    if (ctx.db.prepare('SELECT 1 FROM approved_models WHERE connection_id = ? AND model = ?').get(conn.id, m.id)) return;
    const info = ctx.db
      .prepare(
        `INSERT INTO approved_models
           (connection_id, model, label, supports_tools, supports_vision, context_tokens, input_cents_per_mtok,
            output_cents_per_mtok, monthly_budget_cents, personal_data, tier, tier_rank, think, created_at, created_by)
         VALUES (?, ?, ?, ?, 0, ?, 0, 0, NULL, 1, ?, ?, NULL, ?, 'ps-14-local-models')`,
      )
      .run(conn.id, m.id, `${m.label} (local)`, m.supports_tools ? 1 : 0, m.context_tokens || null, m.tier, 10 + i, nowIso(ctx.now()));
    record(ctx, 'ps-14-local-models', 'model.approved', `model:${info.lastInsertRowid}`, { connection_id: conn.id, model: m.id, tier: m.tier, source: 'local catalogue' });
    added += 1;
  });
  return added;
}

/** The models of each class in the order a call by class tries them — for callers to show what is set up. */
export function listTiers(ctx: ModelsContext): { tier: Tier; models: { id: number; label: string; kind: ConnectionKind }[] }[] {
  const usable = listModels(ctx, true);
  return (['small', 'medium', 'large'] as const).map((tier) => ({
    tier,
    models: usable
      .filter((m) => m.tier === tier)
      .sort((x, y) => x.tier_rank - y.tier_rank || x.id - y.id)
      .map((m) => ({ id: m.id, label: m.label, kind: m.kind })),
  }));
}

export interface CallOptions {
  /** The module the call is made for (its machine caller id), passed on to PS-14's queue. */
  module?: string;
  /**
   * False when the caller promised its data stays out of PS-04's log: a
   * document read by class (extract.ts, POST /api/extract) is logged with its tokens,
   * cost and routing, never its text or the answer (docs/PII-MAP.md).
   */
  keepContent?: boolean;
}

/**
 * Whether a model of a class cannot take this call at all — and why. Those
 * are passed over before anything is sent; they are requirements, never a
 * reason to fall back from a model that was tried.
 */
function unfit(ctx: ModelsContext, row: ModelRow, need: { tools: boolean; personalData: boolean }): string | null {
  if (need.personalData && row.personal_data === 0) return 'not approved for personal data';
  if (need.tools && row.supports_tools === 0) return 'takes no tools';
  if (row.monthly_budget_cents !== null && spentMicrocents(ctx.db, row.id, ctx.now()) >= row.monthly_budget_cents * 1_000_000) {
    return 'its monthly budget is used up';
  }
  return null;
}

/**
 * Whether a failed call means "this model cannot be reached right now" —
 * the one case in which a call by class goes on to the next model. A vendor
 * that is down, overloaded or rate-limited is; so is a local model still
 * downloading, and one the vendor no longer has (404: a retired model). A request the vendor refused (a 400, a bad key) is not: the
 * next model would be asked the same wrong thing, and an answer outside the
 * schema is a quality problem, which a different model must not paper over.
 */
function unavailable(err: unknown, kind: ConnectionKind): boolean {
  if (err instanceof ProviderError) return err.status === 404 || err.status === 429 || err.status >= 500 || (kind === 'local' && err.status === 409);
  return !(err instanceof DomainError);
}

export async function runModelChat(ctx: ModelsContext, caller: string, b: Record<string, unknown>, opts: CallOptions = {}): Promise<ModelChatResponse> {
  const errors: FieldError[] = [];
  const modelId = b.model_id;
  const tier = b.tier;
  if (modelId !== undefined && tier !== undefined) errors.push({ field: 'tier', message: 'send model_id or tier, not both' });
  else if (tier !== undefined) {
    if (!isTier(tier)) errors.push({ field: 'tier', message: 'must be small, medium or large' });
  } else if (typeof modelId !== 'number' || !Number.isInteger(modelId)) errors.push({ field: 'model_id', message: 'must be the id of an approved model' });
  const messages = readMessages(b.messages, errors);
  const tools = readTools(b.tools, errors);
  const toolChoice = readToolChoice(b.tool_choice, tools, errors);
  let schema: Schema | undefined;
  if (b.response_schema !== undefined) {
    const problem = schemaProblem(b.response_schema);
    if (problem) errors.push({ field: 'response_schema', message: problem });
    else schema = b.response_schema as Schema;
    if (tools?.length) errors.push({ field: 'response_schema', message: 'send tools or response_schema, not both — ask for the structured answer in its own call' });
  }
  const maxTokens = b.max_tokens;
  if (maxTokens !== undefined && !(typeof maxTokens === 'number' && Number.isInteger(maxTokens) && maxTokens >= 1 && maxTokens <= 200_000)) {
    errors.push({ field: 'max_tokens', message: 'must be a whole number from 1 to 200000' });
  }
  const temperature = b.temperature;
  if (temperature !== undefined && !(typeof temperature === 'number' && temperature >= 0 && temperature <= 2)) {
    errors.push({ field: 'temperature', message: 'must be from 0 to 2' });
  }
  if (b.personal_data !== undefined && typeof b.personal_data !== 'boolean') errors.push({ field: 'personal_data', message: 'must be true or false' });
  if (b.keep_content !== undefined && typeof b.keep_content !== 'boolean') errors.push({ field: 'keep_content', message: 'must be true or false' });
  const priority = b.priority;
  if (priority !== undefined && priority !== 'interactive' && priority !== 'background') errors.push({ field: 'priority', message: 'must be interactive or background' });
  const idempotencyKey = typeof b.idempotency_key === 'string' && b.idempotency_key !== '' ? b.idempotency_key.slice(0, 200) : null;
  if (errors.length) failValidation(errors);

  const requestHash = hashOf({ modelId, tier, messages, tools, toolChoice, schema, maxTokens, temperature });
  if (idempotencyKey) {
    const done = ctx.db.prepare('SELECT * FROM completions WHERE idempotency_key = ? AND approved_model_id IS NOT NULL').get(idempotencyKey) as CompletionRow | undefined;
    if (done) {
      assertSameRequest(done, caller, requestHash);
      return replay(done, schema);
    }
    if (ctx.db.prepare('SELECT 1 FROM completions WHERE idempotency_key = ?').get(idempotencyKey)) {
      fail(409, 'This idempotency_key was used by another kind of call');
    }
  }

  const call: Call = {
    messages,
    tools,
    toolChoice,
    schema,
    maxTokens: maxTokens as number | undefined,
    temperature: temperature as number | undefined,
    priority: (priority as 'interactive' | 'background' | undefined) ?? 'interactive',
    module: opts.module,
    idempotencyKey,
    requestHash,
    caller,
    keepContent: opts.keepContent === false ? 'never' : b.keep_content === false ? 'replay' : 'log',
  };
  // Tools bring back whatever they read — customers, staff, mail. A caller that
  // offers some and does not say what is in there is taken to mean the careful
  // answer; forgetting the flag must not be what sends it to any vendor.
  const personalData = (b.personal_data as boolean | undefined) ?? (tools?.length ?? 0) > 0;

  if (tier === undefined) {
    const row = ctx.db.prepare('SELECT * FROM approved_models WHERE id = ?').get(modelId) as ModelRow | undefined;
    if (!row) fail(404, 'Model not found — only approved models can be called by id');
    const conn = connectionRow(ctx.db, row.connection_id)!;
    if (row.withdrawn_at !== null) fail(409, 'The admin withdrew this model');
    if (conn.disabled === 1) fail(409, 'The admin disabled the connection of this model');
    if (tools?.length && row.supports_tools === 0) fail(422, 'This model is not approved for tool calls', [{ field: 'tools', message: 'the model does not take tools' }]);
    if (personalData && row.personal_data === 0) fail(409, 'This model is not approved for personal data');
    // Checked before the call, so a spent budget costs nothing more. Calls
    // already in flight can still overshoot it by their own cost.
    if (row.monthly_budget_cents !== null && spentMicrocents(ctx.db, row.id, ctx.now()) >= row.monthly_budget_cents * 1_000_000) {
      fail(409, 'The monthly budget of this model is used up');
    }
    try {
      return await callModel(ctx, row, conn, call, null);
    } catch (err) {
      throw unreachable(err);
    }
  }

  // By class: the admin's order, the unfit passed over, the unreachable left
  // for the next — never a model of another class, and never one that was
  // tried and answered badly.
  const routing: Routing = { tier: tier as Tier, fallback_used: false, skipped: [] };
  const need = { tools: (tools?.length ?? 0) > 0, personalData };
  const candidates = (ctx.db.prepare('SELECT * FROM approved_models WHERE tier = ? AND withdrawn_at IS NULL ORDER BY tier_rank, id').all(tier) as ModelRow[])
    .map((row) => ({ row, conn: connectionRow(ctx.db, row.connection_id)! }))
    .filter(({ conn }) => conn.disabled === 0 && reachable(ctx, conn));
  if (candidates.length === 0) fail(409, `No model is set up for the class "${tier}" — the admin assigns approved models to classes`);
  const fit = candidates.filter(({ row }) => {
    const reason = unfit(ctx, row, need);
    if (reason) routing.skipped.push({ model_id: row.id, label: row.label, reason });
    return reason === null;
  });
  if (fit.length === 0) {
    fail(409, `No model of the class "${tier}" can take this call`, routing.skipped.map((s) => ({ field: `model:${s.model_id}`, message: `${s.label}: ${s.reason}` })));
  }
  let last: unknown;
  for (const { row, conn } of fit) {
    try {
      return await callModel(ctx, row, conn, call, routing);
    } catch (err) {
      if (!unavailable(err, conn.kind as ConnectionKind)) throw unreachable(err);
      last = err;
      routing.skipped.push({ model_id: row.id, label: row.label, reason: unreachable(err).message });
      routing.fallback_used = true;
    }
  }
  throw new DomainError(
    502,
    `No model of the class "${tier}" could be reached: ${unreachable(last).message}`,
    routing.skipped.map((s) => ({ field: `model:${s.model_id}`, message: `${s.label}: ${s.reason}` })),
  );
}

/**
 * One small structured answer from one approved model, for the admin who just
 * approved it. A plain chat works on models that refuse a schema, a tool or a
 * setting, and then the first person to need one finds out.
 */
export async function testModel(ctx: ModelsContext, actor: string, id: number): Promise<{ ok: boolean; error: string | null }> {
  try {
    await runModelChat(ctx, actor, {
      model_id: id,
      messages: [{ role: 'user', content: 'Connection test. Set ok to true.' }],
      response_schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
      temperature: 0,
      max_tokens: 200,
    });
    return { ok: true, error: null };
  } catch (err) {
    if (err instanceof DomainError && err.status !== 502) throw err;
    return { ok: false, error: (err as Error).message };
  }
}

interface Call {
  messages: WireMessage[];
  tools: ToolSpec[] | undefined;
  toolChoice: ToolChoice | undefined;
  schema: Schema | undefined;
  maxTokens: number | undefined;
  temperature: number | undefined;
  priority: 'interactive' | 'background';
  module: string | undefined;
  idempotencyKey: string | null;
  requestHash: string;
  caller: string;
  /** `log`: until the retention; `replay`: only so long that a repeated key gets its answer; `never`. */
  keepContent: 'log' | 'replay' | 'never';
}

/** One model, one call: sent, logged with its cost, and its answer checked against the schema. Vendor errors are thrown as they came. */
async function callModel(ctx: ModelsContext, row: ModelRow, conn: ConnectionRow, call: Call, routing: Routing | null): Promise<ModelChatResponse> {
  const { messages, tools, schema, idempotencyKey } = call;
  const endpoint = endpointOf(ctx, conn);
  const started = Date.now();
  const result = await complete(
    endpoint,
    {
      model: row.model,
      messages,
      tools,
      toolChoice: call.toolChoice,
      responseSchema: schema,
      maxTokens: call.maxTokens,
      temperature: call.temperature,
      think: row.think === null ? null : row.think === 1,
      priority: call.priority,
      onBehalfOf: call.module,
    },
    fetchFor(ctx, conn),
  );
  const latency = Date.now() - started;
  const cost = result.usage.prompt_tokens * row.input_cents_per_mtok + result.usage.completion_tokens * row.output_cents_per_mtok;

  let json: unknown;
  let schemaFailure: string[] | null = null;
  if (schema) {
    try {
      json = parseAnswer(result.text);
      const problems = validate(schema, json);
      if (problems.length) schemaFailure = problems.slice(0, 20);
    } catch {
      schemaFailure = ['$: the answer is not JSON'];
    }
  }

  // Logged even when the answer misses its schema: the vendor was paid, and
  // the budget has to know.
  const kept = call.keepContent === 'log' || (call.keepContent === 'replay' && idempotencyKey !== null);
  const insert = () => ctx.db
    .prepare(
      `INSERT INTO completions
         (provider, model, prompt_key, request, response, prompt_tokens, completion_tokens, latency_ms, idempotency_key, request_hash,
          created_at, approved_model_id, cost_microcents, caller, tool_calls, stop_reason, routing, content_until, content_erased_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      conn.kind,
      row.model,
      kept
        ? JSON.stringify({ messages, tools: tools?.map((t) => t.name), response_schema: schema !== undefined })
        : JSON.stringify({ content: NOT_KEPT, messages: messages.length, response_schema: schema !== undefined }),
      kept ? result.text : '',
      result.usage.prompt_tokens,
      result.usage.completion_tokens,
      latency,
      schemaFailure ? null : idempotencyKey,
      idempotencyKey ? call.requestHash : null,
      nowIso(ctx.now()),
      row.id,
      cost,
      call.caller,
      kept && result.toolCalls.length ? JSON.stringify(result.toolCalls) : null,
      result.stopReason,
      routing ? JSON.stringify(routing) : null,
      kept ? contentUntil(call.keepContent === 'log', ctx.now()) : null,
      kept ? null : nowIso(ctx.now()),
    );
  let info: { lastInsertRowid: number | bigint };
  try {
    info = insert();
  } catch (err) {
    // Two requests with one key both reached the vendor (the check above and
    // this insert are an await apart): the first stored answer is the answer
    // to both, as in chat.ts. A key a legacy call already used is a conflict.
    const done = idempotencyKey
      ? (ctx.db.prepare('SELECT * FROM completions WHERE idempotency_key = ?').get(idempotencyKey) as CompletionRow | undefined)
      : undefined;
    if (!done) throw err;
    if (done.approved_model_id === null) fail(409, 'This idempotency_key was used by another kind of call');
    assertSameRequest(done, call.caller, call.requestHash);
    return replay(done, schema);
  }
  if (schema && result.stopReason === 'refused') fail(502, 'The model declined to answer, or its provider stopped it');
  if (schemaFailure && result.stopReason === 'length') fail(502, 'The answer was cut off at max_tokens before it was complete');
  if (schemaFailure) {
    throw new DomainError(
      502,
      'The model answered outside the response_schema',
      schemaFailure.map((message) => ({ field: 'answer', message })),
    );
  }
  return {
    id: Number(info.lastInsertRowid),
    model_id: row.id,
    provider: conn.kind as ConnectionKind,
    model: row.model,
    text: result.text,
    tool_calls: result.toolCalls,
    stop_reason: result.stopReason,
    ...(schema ? { json } : {}),
    usage: result.usage,
    cost_microcents: cost,
    ...(routing ? { routing } : {}),
  };
}

/**
 * What each module spent in a month, per model — calls, tokens, cost and
 * time, summed from the call log. The module is the machine caller; "for
 * <person>" after it is who the module acted for, kept in the log, not here.
 */
export function usage(db: Database.Database, month: string) {
  return db
    .prepare(
      `SELECT CASE WHEN instr(c.caller, ' for ') > 0 THEN substr(c.caller, 1, instr(c.caller, ' for ') - 1) ELSE COALESCE(c.caller, 'unknown') END AS caller,
              c.approved_model_id AS model_id, m.label AS label, COUNT(*) AS calls,
              SUM(c.prompt_tokens) AS prompt_tokens, SUM(c.completion_tokens) AS completion_tokens,
              SUM(c.cost_microcents) AS cost_microcents, SUM(c.latency_ms) AS latency_ms,
              SUM(CASE WHEN c.routing IS NOT NULL AND json_extract(c.routing, '$.fallback_used') = 1 THEN 1 ELSE 0 END) AS fallbacks
       FROM completions c LEFT JOIN approved_models m ON m.id = c.approved_model_id
       WHERE c.approved_model_id IS NOT NULL AND substr(c.created_at, 1, 7) = ?
       GROUP BY 1, 2 ORDER BY 1, 3`,
    )
    .all(month);
}
