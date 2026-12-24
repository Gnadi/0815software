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

// ── Reading a document into fields ───────────────────────────────────────

/**
 * POST /api/extract: a model reads a text, or a picture, into the fields the
 * caller's JSON Schema names. PS-04 knows no document type — PS-15 Document
 * Reading knows invoices and asks this for what only a model can read.
 */
export interface ExtractRequest {
  /** What to read and how — the caller's prompt. */
  instructions: string;
  /** The fields, as a JSON Schema object: forced on a class's models, written into the prompt for a vendor by name. */
  schema: Record<string, unknown>;
  /** The document's text … */
  text?: string;
  /** … or a picture of it (a scan, a photo), for a vision model only. */
  content_base64?: string;
  content_type?: string;
  /** A class of approved models (text only) … */
  tier?: Tier;
  /** … or a vendor by name. Not both. */
  provider?: ProviderName;
  /** Whether the document holds personal data (default true): a model not approved for it is passed over. */
  personal_data?: boolean;
}

export interface ExtractResult {
  /** The answer as a JSON object, or null when the model gave none — the caller checks every field. */
  data: Record<string, unknown> | null;
  /** Who read it: a vendor by name, or — read by class — the model's connection kind (`local` for PS-14). */
  provider: ProviderName | ConnectionKind;
  model: string | null;
  /** Only when read by class: which model of the class answered, and which were passed over. */
  routing?: Routing;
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

/**
 * `length`: cut off at the limit, the text is a part. `refused`: the model or
 * its vendor's filter stopped, the text is empty or a fragment. Neither is a
 * finished answer.
 */
export type StopReason = 'end' | 'tool_calls' | 'length' | 'refused';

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
