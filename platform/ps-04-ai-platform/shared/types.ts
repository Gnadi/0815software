/**
 * PS-04 AI Platform — wire contract shared between server and client.
 */

export const PROVIDERS = ['mock', 'anthropic', 'openai', 'gemini', 'ollama', 'kimi'] as const;
export type ProviderName = (typeof PROVIDERS)[number];

export const AI_CAPABILITIES = ['chat', 'embeddings', 'rag', 'agents', 'images', 'speech', 'extraction'] as const;
export type AiCapability = (typeof AI_CAPABILITIES)[number];

export const CHAT_ROLES = ['system', 'user', 'assistant'] as const;
export type ChatRole = (typeof CHAT_ROLES)[number];

export function isProvider(v: string): v is ProviderName {
  return (PROVIDERS as readonly string[]).includes(v);
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
}

export interface ChatRequest {
  model?: string;
  provider?: ProviderName;
  messages?: ChatMessage[];
  prompt_key?: string;
  variables?: Record<string, unknown>;
}

export interface ChatResponse {
  id: number;
  provider: ProviderName;
  model: string;
  text: string;
  usage: Usage;
}

export interface EmbeddingResponse {
  model: string;
  dims: number;
  vectors: number[][];
  usage: Usage;
}

export interface Prompt {
  id: number;
  key: string;
  name: string;
  active_version: number;
  versions: number[];
}

export interface PromptVersion {
  version: number;
  template: ChatMessage[];
  notes: string | null;
  created_at: string;
}

export interface RagResult {
  id: number;
  text: string;
  score: number;
}

export interface FieldError {
  field: string;
  message: string;
}

// ── Document extraction ──────────────────────────────────────────────────

/**
 * How sure a field is:
 *   exact    read from a structured e-invoice (XRechnung, ZUGFeRD, UBL, ebInterface)
 *   found    read from the text next to a label that names it
 *   derived  computed from other fields (gross − tax, issue date + payment term)
 *   guess    a pattern without a label (the supplier's name from its legal form)
 *   model    read by a vision/language model — check it against the document
 */
export const FIELD_CONFIDENCES = ['exact', 'found', 'derived', 'guess', 'model'] as const;
export type FieldConfidence = (typeof FIELD_CONFIDENCES)[number];

export const EXTRACTION_SOURCES = ['e-invoice', 'text', 'model'] as const;
export type ExtractionSource = (typeof EXTRACTION_SOURCES)[number];

export type EInvoiceSyntax = 'cii' | 'ubl' | 'ebinterface';

export interface ExtractedFields {
  document_type: 'invoice' | 'credit_note';
  supplier_name: string | null;
  supplier_vat_id: string | null;
  /** Normalized (no spaces, upper case). */
  iban: string | null;
  bic: string | null;
  invoice_number: string | null;
  issue_date: string | null;
  due_date: string | null;
  currency: string | null;
  net_cents: number | null;
  tax_cents: number | null;
  gross_cents: number | null;
  /** What is still to pay — below the gross when something was prepaid. */
  payable_cents: number | null;
  /** The buyer's purchase order (EN 16931 BT-13), not the buyer reference. */
  po_number: string | null;
  payment_reference: string | null;
}

export interface ExtractedLine {
  description: string;
  /** The supplier's article number (EN 16931 BT-155) — what a PO line's SKU is compared with. */
  item_id: string | null;
  quantity: number | null;
  unit_code: string | null;
  unit_price_cents: number | null;
  net_cents: number | null;
  vat_rate: number | null;
}

export interface InvoiceExtraction {
  source: ExtractionSource;
  /** The e-invoice syntax, when the source is one. */
  syntax: EInvoiceSyntax | null;
  /** True when the XML came out of a PDF (ZUGFeRD / Factur-X). */
  embedded: boolean;
  /** Who read it: a vendor by name, or — read by class — the model's connection kind (`local` for PS-14). */
  provider: ProviderName | ConnectionKind;
  model: string | null;
  /** Only when read by class: which model of the class answered, and which were passed over. */
  routing?: Routing;
  fields: ExtractedFields;
  confidence: Partial<Record<keyof ExtractedFields, FieldConfidence>>;
  lines: ExtractedLine[];
  /** What a person should look at before saving: inconsistent totals, a bad IBAN, a credit note … */
  warnings: string[];
  /** SHA-256 of the document bytes — lets the caller spot the same document twice. */
  document_sha256: string;
}

export interface ExtractInvoiceRequest {
  /** The document, base64 — PDF, XML, plain text, PNG or JPEG. */
  content_base64?: string;
  content_type?: string;
  filename?: string;
  /** Or the invoice's text, pasted. */
  text?: string;
  /** The caller's own identifiers, never taken as the supplier's. */
  own?: { names?: string[]; vat_ids?: string[]; ibans?: string[] };
  /** A model to read what has no structured data: scans, photos, odd layouts. */
  provider?: ProviderName;
  /**
   * Or a class of approved models (local ones first) to read a text layer or
   * pasted text. Not with `provider`. A scan still needs a vision model.
   */
  tier?: Tier;
}

// ── Model connections and approved models ────────────────────────────────

/**
 * How PS-04 talks to a model vendor. `openai-compatible` covers Mistral, Kimi,
 * Groq, OpenRouter, Azure OpenAI, IONOS/StackIT, LM Studio, vLLM, LocalAI …:
 * a base URL and, usually, a key — a new vendor needs a connection, not code.
 * `mock` is only ever used when named, for demos and tests. `local` is PS-14,
 * the open-weight models on this server: made from LOCAL_MODELS_URL only,
 * never by hand, and its installed models are approved by themselves.
 */
export const CONNECTION_KINDS = ['anthropic', 'openai', 'gemini', 'ollama', 'openai-compatible', 'local', 'mock'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

export function isConnectionKind(v: unknown): v is ConnectionKind {
  return typeof v === 'string' && (CONNECTION_KINDS as readonly string[]).includes(v);
}

export interface ModelConnection {
  id: number;
  kind: ConnectionKind;
  name: string;
  base_url: string | null;
  /** Never the key: whether one is set and its last four characters. */
  key: { set: boolean; ends_with: string | null };
  /** `env` = taken from ANTHROPIC_API_KEY & co. at start; changed there, not here. */
  source: 'admin' | 'env';
  /** False when an env connection's variable is gone, or the admin disabled it. */
  available: boolean;
  disabled: boolean;
  created_at: string;
  created_by: string;
}

export interface ApprovedModel {
  id: number;
  connection_id: number;
  connection_name: string;
  kind: ConnectionKind;
  /** The vendor's model id, e.g. "claude-sonnet-5". */
  model: string;
  /** What people see, e.g. "Claude Sonnet (Firma)". */
  label: string;
  supports_tools: boolean;
  supports_vision: boolean;
  context_tokens: number | null;
  /** Cents per million tokens, entered by hand (no vendor API states it reliably); local = 0. */
  input_cents_per_mtok: number;
  output_cents_per_mtok: number;
  /** Null = no budget. */
  monthly_budget_cents: number | null;
  /** Whether callers may send personal data to it (a DPA with the vendor, or local). */
  personal_data: boolean;
  /** Derived from the call log: this calendar month (UTC), in cents, rounded up. */
  spent_this_month_cents: number;
  withdrawn: boolean;
  /** The class a call can ask for instead of naming a model; null = only by id. */
  tier: Tier | null;
  /** Order within the tier: the lowest usable one answers, the next when it cannot be reached. */
  tier_rank: number;
  /** Tell an Ollama model to think first (true), not to (false), or say nothing (null). */
  think: boolean | null;
  created_at: string;
  created_by: string;
}

/**
 * What a call may ask for instead of a model: small for the everyday work
 * (classify, extract, draft), medium for longer analysis, large for what
 * small models measurably get wrong.
 */
export const TIERS = ['small', 'medium', 'large'] as const;
export type Tier = (typeof TIERS)[number];

export function isTier(v: unknown): v is Tier {
  return typeof v === 'string' && (TIERS as readonly string[]).includes(v);
}

/** How a call by tier was answered: which model, and which were passed over and why. */
export interface Routing {
  tier: Tier;
  fallback_used: boolean;
  skipped: { model_id: number; label: string; reason: string }[];
}

/** A tool the model may call. The loop that runs it lives in the caller, never here. */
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

export type ToolChoice = 'auto' | 'none' | 'required' | { name: string };

/** One turn of a conversation that may carry tool calls and their results. */
export type WireMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export type StopReason = 'end' | 'tool_calls' | 'length';

/**
 * `POST /api/chat/completions` with `model_id` — an approved model, never a
 * fallback — or with `tier`: the admin's ordered models of that class.
 */
export interface ModelChatRequest {
  model_id?: number;
  tier?: Tier;
  /** `background` waits behind the people on a local model (default interactive). */
  priority?: 'interactive' | 'background';
  messages: WireMessage[];
  tools?: ToolSpec[];
  tool_choice?: ToolChoice;
  /** A JSON Schema the answer must meet; the answer comes back parsed as `json`. */
  response_schema?: Record<string, unknown>;
  /** The caller says the messages carry personal data; refused for a model not approved for it. */
  personal_data?: boolean;
  max_tokens?: number;
  temperature?: number;
  idempotency_key?: string;
}

export interface ModelChatResponse {
  id: number;
  model_id: number;
  provider: ConnectionKind;
  model: string;
  text: string;
  tool_calls: ToolCall[];
  stop_reason: StopReason;
  /** The parsed answer, when a `response_schema` was sent. */
  json?: unknown;
  usage: Usage;
  /** What the call cost at the approved price, in millionths of a cent. */
  cost_microcents: number;
  /** Only for a call by `tier`. */
  routing?: Routing;
}
