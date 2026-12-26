/**
 * Request/response shapes for the Platform Service clients.
 *
 * These are copied (not imported) from each service's `shared/types.ts` so
 * that the services stay standalone packages with no dependency on this one.
 * Kept intentionally minimal — the fields modules actually send and read.
 */

// ── PS-01 Identity ─────────────────────────────────────────────────────
/**
 * What `POST /api/tokens/verify` actually returns for a session token. PS-01
 * stores ids as INTEGER and its verdict carries no expiry — the expiry is
 * checked during verification, not reported — so a consumer typing these as
 * strings, or reading `expiry`, was being lied to.
 */
export interface SessionClaims {
  userId: number;
  orgId: number;
  tokenVersion: number;
}
export interface TokenVerdict {
  valid: boolean;
  claims?: SessionClaims;
  /** Permissions the verified principal holds (sessions and scoped API keys). */
  permissions?: string[];
  /** The principal's organization: its admins are not another organization's. */
  org_slug?: string;
}
export interface LoginResult {
  token: string;
  user: { id: string; email: string; org_id: string };
  /** Set when this sign-in enrolled the second factor: shown to the person once. */
  recovery_codes?: string[];
}

// ── PS-02 Workflow Engine ──────────────────────────────────────────────
export interface WorkflowEvent {
  type: string;
  payload?: Record<string, unknown>;
  idempotency_key?: string;
}
/** A subscription a service made for itself at PS-02. */
export interface WorkflowSubscription {
  id: number;
  event_type: string;
  url: string;
  active: boolean;
  owner: string | null;
  created_at: string;
}
export interface RunWorkflowInput {
  input?: Record<string, unknown>;
  idempotency_key?: string;
}
/** Fan-out result of ingesting an event (POST /api/events). */
export interface IngestResult {
  /** Distinct instances the event started (a replayed key counts once). */
  matched: number;
  instance_ids: number[];
  enqueued: number;
  /** Matching triggers whose workflow is disabled or gone. */
  skipped: number;
  /** Starts that resolved to an instance this idempotency key already made. */
  replayed: number;
}
export interface WorkflowInstance {
  id: number;
  workflow_key: string;
  workflow_version: number;
  idempotency_key: string | null;
  created_at: string;
  current_step: string | null;
  status: string;
}
export interface WorkflowInstanceEvent {
  id: number;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}
export interface WorkflowInstanceDetail extends WorkflowInstance {
  input: Record<string, unknown>;
  events: WorkflowInstanceEvent[];
  allowed_transitions: string[];
}

// ── PS-03 Notification Hub ─────────────────────────────────────────────
export interface SendMessageInput {
  channel: string;
  to: string;
  /** Provide either a template + variables, or a raw subject/body. */
  template_key?: string;
  variables?: Record<string, unknown>;
  subject?: string;
  body?: string;
  idempotency_key?: string;
}
export interface Message {
  id: string;
  channel: string;
  status: string;
}

// ── PS-04 AI Platform ──────────────────────────────────────────────────
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}
export interface ChatInput {
  messages: ChatMessage[];
  provider?: string;
  model?: string;
  idempotency_key?: string;
  /** True: only the demo or the company's own Ollama may take it — a vendor by name was never approved for people's data. */
  personal_data?: boolean;
  /** False when the caller keeps its own record (see `ModelChatInput`). */
  keep_content?: boolean;
}
export interface ChatResult {
  id: number;
  text: string;
  provider: string;
  model: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
}
/** A model the PS-04 admin approved — what a caller may name by `id`. */
export interface ApprovedModel {
  id: number;
  connection_id: number;
  connection_name: string;
  kind: 'anthropic' | 'openai' | 'gemini' | 'ollama' | 'openai-compatible' | 'local' | 'mock';
  model: string;
  label: string;
  supports_tools: boolean;
  supports_vision: boolean;
  context_tokens: number | null;
  input_cents_per_mtok: number;
  output_cents_per_mtok: number;
  monthly_budget_cents: number | null;
  personal_data: boolean;
  spent_this_month_cents: number;
  withdrawn: boolean;
  /** The class a call can ask for instead of this model; null = only by id. */
  tier: ModelTier | null;
  /** Order within the class: the lowest usable model answers. */
  tier_rank: number;
  think: boolean | null;
  created_at: string;
  created_by: string;
}
/** small: classify, extract, draft · medium: longer analysis · large: what small models get wrong. */
export type ModelTier = 'small' | 'medium' | 'large';
/** How a call by class was answered: the models passed over, and why. */
export interface ModelRouting {
  tier: ModelTier;
  fallback_used: boolean;
  skipped: { model_id: number; label: string; reason: string }[];
}
export interface ToolSpec {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}
export type WireMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
/**
 * A call to an approved model (`model_id`), which never falls back — a
 * failing vendor is a 502 with the reason, a spent budget or a withdrawn
 * model a 409 — or to a class (`tier`): the admin's models of that class in
 * their order, the next one only when one cannot be reached.
 */
export interface ModelChatInput {
  model_id?: number;
  tier?: ModelTier;
  /** `background` lets people go first on a local model (default interactive). */
  priority?: 'interactive' | 'background';
  messages: WireMessage[];
  tools?: ToolSpec[];
  tool_choice?: 'auto' | 'none' | 'required' | { name: string };
  response_schema?: Record<string, unknown>;
  /** Whether what is sent names people. Unset, a call with `tools` counts as true. */
  personal_data?: boolean;
  /** False when the caller keeps its own record: PS-04 holds the text an hour, for a repeated key, and no longer. */
  keep_content?: boolean;
  max_tokens?: number;
  temperature?: number;
  idempotency_key?: string;
  /** The person the call is made for, recorded beside the calling module. */
  actor?: string;
}
export interface ModelChatResult {
  id: number;
  model_id: number;
  provider: ApprovedModel['kind'];
  model: string;
  text: string;
  tool_calls: ToolCall[];
  /** `length`: cut off at its limit. `refused`: the model or its vendor's filter stopped. Neither is a finished answer. */
  stop_reason: 'end' | 'tool_calls' | 'length' | 'refused';
  json?: unknown;
  usage: { prompt_tokens: number; completion_tokens: number };
  cost_microcents: number;
  /** Only for a call by `tier`. */
  routing?: ModelRouting;
}
export interface RagSearchInput {
  collection: string;
  query: string;
  /** Number of nearest documents to return (service default 3). */
  k?: number;
}
export interface RagResult {
  id: number;
  text: string;
  score: number;
}
export interface EmbedResult {
  model: string;
  dims: number;
  vectors: number[][];
  usage: { prompt_tokens: number; completion_tokens: number };
}

/** PS-04 `POST /api/extract`: a model reads a text or a picture into the fields a JSON Schema names. */
export interface ExtractInput {
  instructions: string;
  schema: Record<string, unknown>;
  text?: string;
  content_base64?: string;
  content_type?: string;
  /** A class (text only) or a vendor by name — one of them. */
  tier?: ModelTier;
  provider?: string;
  /** Default true: a model not approved for personal data is passed over. */
  personal_data?: boolean;
}
export interface ExtractOutput {
  /** The first JSON object in the answer, or null — check every field. */
  data: Record<string, unknown> | null;
  provider: string;
  model: string | null;
  routing?: ModelRouting;
}

// ── PS-15 Document Reading ─────────────────────────────────────────────

/** How sure a read field is — see PS-15 `shared/types.ts`. */
export type ExtractionConfidence = 'exact' | 'found' | 'derived' | 'guess' | 'model' | 'doubtful';
export interface ExtractedInvoiceFields {
  document_type: 'invoice' | 'credit_note';
  supplier_name: string | null;
  supplier_vat_id: string | null;
  iban: string | null;
  bic: string | null;
  invoice_number: string | null;
  issue_date: string | null;
  due_date: string | null;
  currency: string | null;
  net_cents: number | null;
  tax_cents: number | null;
  gross_cents: number | null;
  payable_cents: number | null;
  po_number: string | null;
  payment_reference: string | null;
}
export interface ExtractedInvoiceLine {
  description: string;
  item_id: string | null;
  quantity: number | null;
  unit_code: string | null;
  unit_price_cents: number | null;
  net_cents: number | null;
  vat_rate: number | null;
}
export interface InvoiceExtraction {
  source: 'e-invoice' | 'text' | 'model';
  syntax: 'cii' | 'ubl' | 'ebinterface' | null;
  embedded: boolean;
  /** A vendor, or for a read by class the model's connection kind (`local`: PS-14). */
  provider: string;
  model: string | null;
  /** Only for a read by class. */
  routing?: ModelRouting;
  fields: ExtractedInvoiceFields;
  confidence: Partial<Record<keyof ExtractedInvoiceFields, ExtractionConfidence>>;
  lines: ExtractedInvoiceLine[];
  warnings: string[];
  document_sha256: string;
}
export interface ReadInvoiceInput {
  content_base64?: string;
  content_type?: string;
  filename?: string;
  text?: string;
  own?: { names?: string[]; vat_ids?: string[]; ibans?: string[] };
  /** A vendor by name (PS-04) for what has no structured data — a scan only with "anthropic" … */
  provider?: string;
  /** … or a class of PS-04's approved models, text and text layers only. Neither: no model is asked. */
  tier?: ModelTier;
}

// ── PS-05 Integration Hub ──────────────────────────────────────────────
export interface ProxyInput {
  method?: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}
export interface SyncJob {
  id: number;
  connection_id: number;
  kind: string;
  status: string;
  records: number;
  created_at: string;
  updated_at: string;
}

/** A mailbox connection's unread mail, parsed by PS-05 (provider `imap`). */
export interface MailAddress {
  name: string | null;
  address: string;
}
export interface MailAttachment {
  filename: string;
  content_type: string;
  size: number;
  inline: boolean;
  content_id: string | null;
  content_base64: string;
}
export interface MailMessage {
  uid: number;
  size: number;
  /** Too large to fetch whole: headers only. */
  body_omitted: boolean;
  /** Without angle brackets; deduplicate on it. */
  message_id: string | null;
  from: MailAddress | null;
  reply_to: MailAddress | null;
  to: MailAddress[];
  subject: string;
  date: string | null;
  in_reply_to: string | null;
  references: string[];
  text: string;
  /** Why it looks machine-sent (auto-reply, bounce, list), or null. */
  automated: string | null;
  attachments: MailAttachment[];
}
export interface MailFetchResult {
  mailbox: string;
  uidvalidity: number;
  messages: MailMessage[];
  remaining: number;
}
/** A connection as PS-05 lists it — credentials never included. */
export interface IntegrationConnection {
  id: number;
  provider: string;
  name: string;
  status: string;
  scopes: string;
  external_account: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}
export interface MailboxProbeResult {
  mailbox: string;
  uidvalidity: number;
  exists: number;
  unseen: number;
}

// ── PS-06 Files ────────────────────────────────────────────────────────
export interface PutObjectInput {
  bucket: string;
  key: string;
  /** Base64-encoded content. */
  content_base64: string;
  content_type?: string;
  metadata?: Record<string, string>;
  retain_until?: string;
}
export interface ObjectInfo {
  bucket: string;
  key: string;
  size: number;
  content_type: string;
  sha256: string;
  metadata: Record<string, string>;
  created_at: string;
  /** Last day it can be neither replaced nor deleted. Absent from a PS-06 that does not know retention yet. */
  retain_until?: string | null;
}

// ── PS-08 Payments ─────────────────────────────────────────────────────
export interface CreateIntentInput {
  reference: string;
  amount_minor: number;
  currency?: string;
  provider?: 'mock' | string;
  /** Start it at once (needs the `intents:confirm` grant). */
  confirm?: boolean;
  idempotency_key?: string;
  /** What the customer reads on the payment page. */
  description?: string;
  /** Where the customer comes back to after paying — and, unless `cancel_url` says otherwise, after giving up. */
  return_url?: string;
  cancel_url?: string;
}
export interface LedgerEntry {
  id: number;
  intent_id: number;
  direction: 'credit' | 'debit';
  amount_minor: number;
  reason: string;
  created_at: string;
}
export interface PaymentIntent {
  id: number;
  public_id: string;
  reference: string;
  provider: string;
  amount_minor: number;
  currency: string;
  status: string;
  amount_refunded_minor: number;
  /** Refunds asked for whose outcome is not known yet. */
  amount_refund_pending_minor?: number;
  /** The page to send the customer to while the payment is `processing`; null when there is none. */
  checkout_url?: string | null;
  checkout_expires_at?: string | null;
  created_at: string;
  events?: { id: number; type: string; amount_minor: number | null; created_at: string }[];
  ledger?: LedgerEntry[];
}

// ── PS-07 Audit Log ────────────────────────────────────────────────────
export interface AuditEventInput {
  actor: string;
  org?: string;
  action: string;
  resource: string;
  before?: unknown;
  after?: unknown;
  metadata?: Record<string, unknown>;
  /** Optional client-chosen key; replaying the same key returns the original event. */
  idempotency_key?: string;
}
export interface AuditEvent extends AuditEventInput {
  id: number;
  hash: string;
  prev_hash: string | null;
  recorded_at: string;
}

/**
 * A page of a list over a table that grows: `limit` defaults to 50 and may be
 * at most 200 (a larger value is a 422, not a silent clamp), `offset` counts
 * rows to skip. The same in every Platform Service.
 */
export interface PageQuery {
  limit?: number;
  offset?: number;
}

/**
 * What every paged list answers beside its rows. `total` counts every row the
 * filters match, so a caller that needs them all walks the pages until it has
 * `total` — one call is never "everything".
 */
export interface PageInfo {
  total: number;
  limit: number;
  offset: number;
}

// ── PS-05 connector gateway ─────────────────────────────────────────────

export type ConnectorStatus = 'requested' | 'draft' | 'active' | 'changed' | 'withdrawn';
export type ConnectorAuthMode = 'person' | 'company' | 'none';

/** One action as a connector offers it, or as an approved version pins it. */
export interface ConnectorAction {
  name: string;
  title: string;
  /** The text the model reads — for an approved action, the approved text. */
  description: string;
  input_schema: Record<string, unknown>;
  access: 'read' | 'write';
  personal_data: boolean;
  remote_tool: string | null;
  hash: string;
  /** Work IQ: the mapped tool is not on the server. */
  missing?: boolean;
  reviewed_read?: boolean;
}

export interface GatewayConnector {
  id: number;
  name: string;
  kind: ConnectorKind;
  template: 'workiq' | null;
  /** Actions are named `<prefix>.<name>`; both Microsoft kinds share `m365`. */
  prefix: string;
  status: ConnectorStatus;
  reason: string;
  requested_by: string;
  settings: {
    url?: string;
    auth_mode: ConnectorAuthMode;
    tenant?: string;
    client_id?: string;
    allowed_people?: string[];
    daily_limit: number;
    /** Web: who answers web_search; its key is the connector's secret. */
    search_provider?: 'brave';
    search_price_microcents?: number;
    site_rule?: 'public' | 'list';
    allowed_sites?: string[];
    blocked_sites?: string[];
    with_company_data?: boolean;
    /** Browser: where the run's person may take over to sign in (exact hosts). */
    login_sites?: string[];
    self_confirm_logins?: boolean;
    /** Browser: preview addresses a check agent tests (exact origins; PS-13 must list them too). */
    preview_sites?: string[];
  };
  has_secret: boolean;
  discovered: ConnectorAction[] | null;
  discovered_at: string | null;
  version: { version: number; hash: string; approved_by: string; approved_at: string; definition: { url: string | null; auth_mode: ConnectorAuthMode; actions: ConnectorAction[]; web?: WebRule; browser?: BrowserRule } } | null;
  accounts: { person: string; external_account: string | null; connected_at: string }[];
  calls_today: number;
  created_at: string;
  updated_at: string;
}

export interface ConnectorEvent {
  type: string;
  actor: string;
  meta: Record<string, unknown>;
  at: string;
}

/** `mcp`: any remote MCP server; `m365_graph`: Microsoft 365 through Graph; `web`: searching and reading the open web; `browser`: a visible browser (PS-13). */
export type ConnectorKind = 'mcp' | 'm365_graph' | 'web' | 'browser';

/** The browser connector's approved rule: the web rule without searching, and the login list. */
export interface BrowserRule {
  rule: 'public' | 'list';
  allowed_sites: string[];
  blocked_sites: string[];
  with_company_data: boolean;
  login_sites: string[];
  self_confirm_logins: boolean;
  /** Exact origins of previews, often inside the network (absent when none). */
  preview_sites?: string[];
}

/** What a browser action came to (PS-13): done, waiting for the person, or declined by them. */
/** Sign-in websites people confirmed for themselves, and those the admin blocked (PS-13). */
export interface BrowserLoginSites {
  confirmed: { person: string; host: string; confirmed_at: string }[];
  blocked: { host: string; blocked_by: string; blocked_at: string }[];
}

/** A remembered browser sign-in, as its person sees it (PS-05). */
export interface BrowserSignIn {
  id: number;
  connector_id: number;
  /** The caller's name for the agent, e.g. `mod-18:agent-3`. */
  agent: string;
  host: string;
  created_at: string;
  expires_at: string;
}

export interface BrowserActResult {
  status: 'done' | 'waiting' | 'declined';
  text: string;
  /** While waiting: what to wait on, and why. */
  wait?: number;
  reason?: 'login' | 'second_factor' | 'captcha' | 'stuck' | 'confirm';
  /** The PS-13 session. */
  session?: number;
  /** Declined because the browser is gone: what waited for it cannot resume. */
  ended?: true;
}

/** A file the run's browser downloaded after its person's yes; PS-13 checked its kind and size. */
export interface BrowserFile {
  name: string;
  type: string;
  size: number;
  sha256: string;
  /** Base64. */
  content: string;
}

/** Derived from a browser session's events (PS-13). */
export type BrowserSessionState = 'working' | 'needs_person' | 'confirm' | 'taken_over' | 'paused' | 'closed';

export interface BrowserSessionView {
  id: number;
  ref: string;
  person: string;
  state: BrowserSessionState;
  url: string | null;
  host: string | null;
  waiting: { reason: 'login' | 'second_factor' | 'captcha' | 'stuck' | 'confirm'; host: string | null; what: string | null; login_allowed: boolean | null; sending?: { to: string | null; method: string; fields: { name: string; value: string }[] } | null } | null;
  /** Holds a sign-in — remembered or its person's: what it shows is no longer public. */
  signed_in?: boolean;
  /** While its person operates it: sign-in websites on screen, and whether they may type there. */
  sign_in_pages?: { host: string; allowed: boolean }[];
  created_at: string;
  closes_at: string;
  events: { type: string; detail: Record<string, unknown> | null; actor: string; at: string }[];
}

/** A person's input while they operate the browser. */
export type BrowserInput = { type: 'click'; x: number; y: number } | { type: 'scroll'; x: number; y: number; dy: number } | { type: 'key'; key: string } | { type: 'text'; text: string };

/** The web connector's approved rule: which websites, and whether runs with company data may read the web (then only the list). */
export interface WebRule {
  rule: 'public' | 'list';
  allowed_sites: string[];
  blocked_sites: string[];
  with_company_data: boolean;
  search_provider: 'brave' | null;
}

/** An approved action as agents see it. */
export interface GatewayAction {
  connector_id: number;
  connector: string;
  kind: ConnectorKind;
  template: 'workiq' | null;
  version: number;
  /** `<prefix>.<name>`, e.g. `m365.mail_search`. */
  action: string;
  name: string;
  title: string;
  description: string;
  input_schema: Record<string, unknown>;
  access: 'read' | 'write';
  personal_data: boolean;
  auth_mode: ConnectorAuthMode;
  /** Whether the person asked about can use it now; `reason` says why not. */
  ready: boolean;
  reason: string | null;
}

export interface GatewayCallResult {
  result: unknown;
  /** The result as JSON text, at most 100 kB. */
  text: string;
  bytes: number;
  version: number | null;
  /** What the call cost (a web search), in millionths of a cent; 0 for most. */
  cost_microcents: number;
}

export interface GatewayCall {
  id: number;
  connector_id: number;
  action: string;
  person: string;
  run_id: string | null;
  test: boolean;
  ok: boolean;
  error: string | null;
  duration_ms: number;
  bytes: number;
  at: string;
}
