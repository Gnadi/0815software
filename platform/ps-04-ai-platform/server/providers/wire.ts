import type { ConnectionKind, StopReason, ToolCall, ToolChoice, ToolSpec, Usage, WireMessage } from '../../shared/types.js';
import { minimalInstance, type Schema } from '../schema.js';
import { mockChat } from './mock.js';
import { approxTokens, type FetchLike } from './index.js';

/**
 * One request shape for every vendor: messages that may carry tool calls and
 * tool results, tools as JSON Schema, an optional answer schema. Each adapter
 * is a single `fetch` (no SDK, CLAUDE.md rule 6) and translates both ways, so
 * a caller's tool loop never learns which vendor answered.
 *
 * The loop itself is not here. PS-04 hands back the calls the model asked for;
 * only the caller knows which of them the person may run, and PS-04 never
 * calls a module (modules → services, never back).
 */

export interface Endpoint {
  kind: ConnectionKind;
  baseUrl: string | null;
  apiKey: string | null;
}

export interface CompletionRequest {
  model: string;
  messages: WireMessage[];
  tools?: ToolSpec[];
  toolChoice?: ToolChoice;
  responseSchema?: Schema;
  maxTokens?: number;
  temperature?: number;
  /** Ollama and PS-14: think first or not; unset, the model's own default. */
  think?: boolean | null;
  /** PS-14 only: whether a person waits on this answer, and for which module it is. */
  priority?: 'interactive' | 'background';
  onBehalfOf?: string;
}

export interface CompletionResult {
  text: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
  usage: Usage;
}

export interface VendorModel {
  id: string;
  name: string | null;
}

/** A vendor that answered, but not with a completion: its status and what it said. */
export class ProviderError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const DEFAULT_MAX_TOKENS = 4096;
/** The tool an Anthropic model is made to call when an answer schema is asked for. */
const ANSWER_TOOL = 'give_answer';

function base(endpoint: Endpoint, fallback: string): string {
  return (endpoint.baseUrl ?? fallback).replace(/\/+$/, '');
}

/** What the vendor said went wrong, without echoing a whole HTML error page. */
async function failure(vendor: string, res: { status: number; json: () => Promise<unknown> }): Promise<never> {
  let detail = '';
  try {
    const body = (await res.json()) as { error?: { message?: string } | string; message?: string };
    const raw = typeof body.error === 'string' ? body.error : body.error?.message ?? body.message ?? '';
    detail = String(raw).slice(0, 300);
  } catch {
    // Not JSON — the status says enough.
  }
  throw new ProviderError(res.status, `${vendor} answered HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
}

function parseArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // A model that wrote broken JSON as arguments: the caller's schema check refuses `{}` with a reason.
    }
  }
  return {};
}

function fallbackUsage(req: CompletionRequest, text: string): Usage {
  return { prompt_tokens: approxTokens(JSON.stringify(req.messages)), completion_tokens: approxTokens(text) };
}

// ── OpenAI and everything that speaks its format ────────────────────────────

function openaiMessages(messages: WireMessage[]): unknown[] {
  return messages.map((m) => {
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
    if (m.role === 'assistant' && m.tool_calls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.tool_calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

function openaiToolChoice(choice: ToolChoice | undefined): unknown {
  if (choice === undefined) return undefined;
  if (typeof choice === 'object') return { type: 'function', function: { name: choice.name } };
  return choice;
}

async function openaiComplete(endpoint: Endpoint, req: CompletionRequest, fetchImpl: FetchLike): Promise<CompletionResult> {
  const vendor = endpoint.kind === 'openai' ? 'OpenAI' : 'The endpoint';
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (endpoint.apiKey) headers.authorization = `Bearer ${endpoint.apiKey}`;
  const res = await fetchImpl(`${base(endpoint, 'https://api.openai.com/v1')}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: req.model,
      messages: openaiMessages(req.messages),
      tools: req.tools?.length ? req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) : undefined,
      tool_choice: req.tools?.length ? openaiToolChoice(req.toolChoice) : undefined,
      response_format: req.responseSchema ? { type: 'json_schema', json_schema: { name: 'answer', schema: req.responseSchema } } : undefined,
      max_tokens: req.maxTokens,
      temperature: req.temperature,
    }),
  });
  if (!res.ok) await failure(vendor, res);
  const data = (await res.json()) as {
    choices?: { message?: { content?: string | null; tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[] }; finish_reason?: string }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const choice = data.choices?.[0];
  const text = choice?.message?.content ?? '';
  const toolCalls = (choice?.message?.tool_calls ?? []).map((c, i) => ({
    id: c.id ?? `call_${i + 1}`,
    name: c.function?.name ?? '',
    arguments: parseArguments(c.function?.arguments),
  }));
  return {
    text,
    toolCalls,
    stopReason: toolCalls.length > 0 ? 'tool_calls' : choice?.finish_reason === 'length' ? 'length' : 'end',
    usage: {
      prompt_tokens: data.usage?.prompt_tokens ?? fallbackUsage(req, text).prompt_tokens,
      completion_tokens: data.usage?.completion_tokens ?? approxTokens(text),
    },
  };
}

// ── Anthropic ───────────────────────────────────────────────────────────────

function anthropicMessages(messages: WireMessage[]): unknown[] {
  const out: { role: 'user' | 'assistant'; content: unknown[] }[] = [];
  const push = (role: 'user' | 'assistant', block: unknown) => {
    // Anthropic wants turns to alternate; consecutive tool results (and a user
    // note after them) belong in one user turn.
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') push('user', { type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content });
    else if (m.role === 'user') push('user', { type: 'text', text: m.content });
    else if (m.role === 'assistant') {
      if (m.content) push('assistant', { type: 'text', text: m.content });
      for (const c of m.tool_calls ?? []) push('assistant', { type: 'tool_use', id: c.id, name: c.name, input: c.arguments });
    }
  }
  return out;
}

async function anthropicComplete(endpoint: Endpoint, req: CompletionRequest, fetchImpl: FetchLike): Promise<CompletionResult> {
  const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  // Anthropic has no answer-format switch that every model honours; a tool it
  // must call, whose input is the answer, is the reliable way to get JSON.
  const tools = req.responseSchema
    ? [{ name: ANSWER_TOOL, description: 'Give the final answer in exactly this shape.', input_schema: req.responseSchema }]
    : req.tools?.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema }));
  const choice = req.responseSchema
    ? { type: 'tool', name: ANSWER_TOOL }
    : !req.tools?.length || req.toolChoice === undefined
      ? undefined
      : typeof req.toolChoice === 'object'
        ? { type: 'tool', name: req.toolChoice.name }
        : { type: req.toolChoice === 'required' ? 'any' : req.toolChoice };
  const res = await fetchImpl(`${base(endpoint, 'https://api.anthropic.com/v1')}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': endpoint.apiKey ?? '', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: req.model,
      max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
      system: system || undefined,
      messages: anthropicMessages(req.messages),
      tools: tools?.length ? tools : undefined,
      tool_choice: choice,
      temperature: req.temperature,
    }),
  });
  if (!res.ok) await failure('Anthropic', res);
  const data = (await res.json()) as {
    content?: { type: string; text?: string; id?: string; name?: string; input?: unknown }[];
    stop_reason?: string;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const blocks = data.content ?? [];
  let text = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
  let toolCalls = blocks
    .filter((b) => b.type === 'tool_use')
    .map((b, i) => ({ id: b.id ?? `call_${i + 1}`, name: b.name ?? '', arguments: parseArguments(b.input) }));
  if (req.responseSchema) {
    // The forced answer tool is how the JSON travels, not a call for the caller to run.
    const answer = toolCalls.find((c) => c.name === ANSWER_TOOL);
    text = answer ? JSON.stringify(answer.arguments) : text;
    toolCalls = [];
  }
  return {
    text,
    toolCalls,
    stopReason: toolCalls.length > 0 ? 'tool_calls' : data.stop_reason === 'max_tokens' ? 'length' : 'end',
    usage: {
      prompt_tokens: data.usage?.input_tokens ?? fallbackUsage(req, text).prompt_tokens,
      completion_tokens: data.usage?.output_tokens ?? approxTokens(text),
    },
  };
}

// ── Google Gemini ───────────────────────────────────────────────────────────

function geminiContents(messages: WireMessage[]): unknown[] {
  // Gemini answers a function call by its name, not an id: find the name the
  // call carried when the result comes back.
  const names = new Map<string, string>();
  const out: unknown[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') {
      for (const c of m.tool_calls ?? []) names.set(c.id, c.name);
      const parts: unknown[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const c of m.tool_calls ?? []) parts.push({ functionCall: { name: c.name, args: c.arguments } });
      out.push({ role: 'model', parts });
    } else if (m.role === 'tool') {
      out.push({ role: 'user', parts: [{ functionResponse: { name: names.get(m.tool_call_id) ?? m.tool_call_id, response: { content: m.content } } }] });
    } else {
      out.push({ role: 'user', parts: [{ text: m.content }] });
    }
  }
  return out;
}

async function geminiComplete(endpoint: Endpoint, req: CompletionRequest, fetchImpl: FetchLike): Promise<CompletionResult> {
  const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const mode =
    req.toolChoice === undefined || req.toolChoice === 'auto' ? 'AUTO' : req.toolChoice === 'none' ? 'NONE' : 'ANY';
  const res = await fetchImpl(`${base(endpoint, 'https://generativelanguage.googleapis.com/v1beta')}/models/${encodeURIComponent(req.model)}:generateContent`, {
    method: 'POST',
    // In a header rather than `?key=`, so the key never lands in a proxy's access log.
    headers: { 'content-type': 'application/json', 'x-goog-api-key': endpoint.apiKey ?? '' },
    body: JSON.stringify({
      contents: geminiContents(req.messages),
      systemInstruction: system ? { parts: [{ text: system }] } : undefined,
      tools: req.tools?.length
        ? [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema })) }]
        : undefined,
      toolConfig: req.tools?.length
        ? { functionCallingConfig: { mode, allowedFunctionNames: typeof req.toolChoice === 'object' ? [req.toolChoice.name] : undefined } }
        : undefined,
      generationConfig: {
        maxOutputTokens: req.maxTokens,
        temperature: req.temperature,
        ...(req.responseSchema ? { responseMimeType: 'application/json', responseJsonSchema: req.responseSchema } : {}),
      },
    }),
  });
  if (!res.ok) await failure('Gemini', res);
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string; functionCall?: { id?: string; name?: string; args?: unknown } }[] }; finishReason?: string }[];
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  };
  const candidate = data.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];
  const text = parts.map((p) => p.text ?? '').join('');
  const toolCalls = parts
    .filter((p) => p.functionCall)
    .map((p, i) => ({ id: p.functionCall!.id ?? `call_${i + 1}`, name: p.functionCall!.name ?? '', arguments: parseArguments(p.functionCall!.args) }));
  return {
    text,
    toolCalls,
    stopReason: toolCalls.length > 0 ? 'tool_calls' : candidate?.finishReason === 'MAX_TOKENS' ? 'length' : 'end',
    usage: {
      prompt_tokens: data.usageMetadata?.promptTokenCount ?? fallbackUsage(req, text).prompt_tokens,
      completion_tokens: data.usageMetadata?.candidatesTokenCount ?? approxTokens(text),
    },
  };
}

// ── Ollama ──────────────────────────────────────────────────────────────────

/**
 * Ollama's chat — and PS-14's, which takes the same shape so that the local
 * models need no adapter of their own. PS-14 wants its machine token instead
 * of a Bearer key, and is told whether a person waits on the answer and for
 * which module it is, to put people first and keep one module from crowding
 * out the others.
 */
async function ollamaComplete(endpoint: Endpoint, req: CompletionRequest, fetchImpl: FetchLike): Promise<CompletionResult> {
  const local = endpoint.kind === 'local';
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (local) {
    if (endpoint.apiKey) headers['x-service-token'] = endpoint.apiKey;
    headers['x-priority'] = req.priority ?? 'interactive';
    if (req.onBehalfOf) headers['x-on-behalf-of'] = req.onBehalfOf;
  } else if (endpoint.apiKey) headers.authorization = `Bearer ${endpoint.apiKey}`;
  const res = await fetchImpl(`${base(endpoint, 'http://localhost:11434')}/api/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: req.model,
      stream: false,
      messages: req.messages.map((m) =>
        m.role === 'assistant' && m.tool_calls?.length
          ? { role: 'assistant', content: m.content, tool_calls: m.tool_calls.map((c) => ({ function: { name: c.name, arguments: c.arguments } })) }
          : m.role === 'tool'
            ? { role: 'tool', content: m.content }
            : { role: m.role, content: m.content },
      ),
      tools: req.tools?.length && req.toolChoice !== 'none'
        ? req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }))
        : undefined,
      format: req.responseSchema,
      ...(req.think !== undefined && req.think !== null ? { think: req.think } : {}),
      options: { num_predict: req.maxTokens, temperature: req.temperature },
    }),
  });
  if (!res.ok) await failure(local ? 'The local models (PS-14)' : 'Ollama', res);
  const data = (await res.json()) as {
    message?: { content?: string; tool_calls?: { function?: { name?: string; arguments?: unknown } }[] };
    done_reason?: string;
    prompt_eval_count?: number;
    eval_count?: number;
  };
  const text = data.message?.content ?? '';
  const toolCalls = (data.message?.tool_calls ?? []).map((c, i) => ({
    id: `call_${i + 1}`,
    name: c.function?.name ?? '',
    arguments: parseArguments(c.function?.arguments),
  }));
  return {
    text,
    toolCalls,
    stopReason: toolCalls.length > 0 ? 'tool_calls' : data.done_reason === 'length' ? 'length' : 'end',
    usage: {
      prompt_tokens: data.prompt_eval_count ?? fallbackUsage(req, text).prompt_tokens,
      completion_tokens: data.eval_count ?? approxTokens(text),
    },
  };
}

// ── Mock: only when named ───────────────────────────────────────────────────

/**
 * Deterministic and offline. Asked for an answer schema, it answers the
 * smallest instance; offered tools after a person's turn, it calls the chosen
 * (or first) one with the smallest valid arguments; after a tool result it
 * answers in text. That is enough for a caller to test its whole loop.
 */
function mockComplete(req: CompletionRequest): CompletionResult {
  const last = req.messages[req.messages.length - 1];
  const plain = req.messages.map((m) => ({ role: m.role === 'tool' ? ('user' as const) : m.role, content: m.content }));
  if (req.responseSchema) {
    const text = JSON.stringify(minimalInstance(req.responseSchema));
    return { text, toolCalls: [], stopReason: 'end', usage: fallbackUsage(req, text) };
  }
  if (req.tools?.length && req.toolChoice !== 'none' && last?.role === 'user') {
    const tool = typeof req.toolChoice === 'object' ? req.tools.find((t) => t.name === (req.toolChoice as { name: string }).name) : req.tools[0];
    if (tool) {
      const call = { id: 'call_1', name: tool.name, arguments: minimalInstance(tool.input_schema) as Record<string, unknown> };
      return { text: '', toolCalls: [call], stopReason: 'tool_calls', usage: fallbackUsage(req, JSON.stringify(call)) };
    }
  }
  const { text, usage } = mockChat(plain, req.model);
  return { text, toolCalls: [], stopReason: 'end', usage };
}

export async function complete(endpoint: Endpoint, req: CompletionRequest, fetchImpl: FetchLike): Promise<CompletionResult> {
  switch (endpoint.kind) {
    case 'anthropic':
      return anthropicComplete(endpoint, req, fetchImpl);
    case 'gemini':
      return geminiComplete(endpoint, req, fetchImpl);
    case 'ollama':
    case 'local':
      return ollamaComplete(endpoint, req, fetchImpl);
    case 'openai':
    case 'openai-compatible':
      return openaiComplete(endpoint, req, fetchImpl);
    case 'mock':
      return mockComplete(req);
  }
}

/** The models a connection offers, read from the vendor — for the admin to approve from. */
export async function listVendorModels(endpoint: Endpoint, fetchImpl: FetchLike): Promise<VendorModel[]> {
  switch (endpoint.kind) {
    case 'mock':
      return [{ id: 'mock-chat-001', name: 'Mock (demo, offline)' }];
    case 'anthropic': {
      const res = await fetchImpl(`${base(endpoint, 'https://api.anthropic.com/v1')}/models?limit=100`, {
        method: 'GET',
        headers: { 'x-api-key': endpoint.apiKey ?? '', 'anthropic-version': '2023-06-01' },
      });
      if (!res.ok) await failure('Anthropic', res);
      const data = (await res.json()) as { data?: { id?: string; display_name?: string }[] };
      return (data.data ?? []).filter((m) => m.id).map((m) => ({ id: m.id!, name: m.display_name ?? null }));
    }
    case 'gemini': {
      const res = await fetchImpl(`${base(endpoint, 'https://generativelanguage.googleapis.com/v1beta')}/models?pageSize=200`, {
        method: 'GET',
        headers: { 'x-goog-api-key': endpoint.apiKey ?? '' },
      });
      if (!res.ok) await failure('Gemini', res);
      const data = (await res.json()) as { models?: { name?: string; displayName?: string }[] };
      return (data.models ?? []).filter((m) => m.name).map((m) => ({ id: m.name!.replace(/^models\//, ''), name: m.displayName ?? null }));
    }
    case 'ollama': {
      const res = await fetchImpl(`${base(endpoint, 'http://localhost:11434')}/api/tags`, { method: 'GET', headers: {} });
      if (!res.ok) await failure('Ollama', res);
      const data = (await res.json()) as { models?: { name?: string }[] };
      return (data.models ?? []).filter((m) => m.name).map((m) => ({ id: m.name!, name: null }));
    }
    case 'local': {
      const res = await fetchImpl(`${base(endpoint, 'http://localhost:4014')}/api/models`, { method: 'GET', headers: endpoint.apiKey ? { 'x-service-token': endpoint.apiKey } : {} });
      if (!res.ok) await failure('The local models (PS-14)', res);
      return localCatalogue(await res.json()).map((m) => ({ id: m.id, name: m.label }));
    }
    case 'openai':
    case 'openai-compatible': {
      const headers: Record<string, string> = {};
      if (endpoint.apiKey) headers.authorization = `Bearer ${endpoint.apiKey}`;
      const res = await fetchImpl(`${base(endpoint, 'https://api.openai.com/v1')}/models`, { method: 'GET', headers });
      if (!res.ok) await failure(endpoint.kind === 'openai' ? 'OpenAI' : 'The endpoint', res);
      const data = (await res.json()) as { data?: { id?: string }[] };
      return (data.data ?? []).filter((m) => m.id).map((m) => ({ id: m.id!, name: null }));
    }
  }
}

/** A model of PS-14's catalogue that is downloaded, the pinned version, and fits this server. */
export interface LocalModel {
  id: string;
  label: string;
  tier: 'small' | 'medium' | 'large';
  supports_tools: boolean;
  context_tokens: number;
}

/** The usable entries of PS-14's `GET /api/models`; anything else in the answer is ignored. */
export function localCatalogue(body: unknown): LocalModel[] {
  const models = (body as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return [];
  return (models as Record<string, unknown>[])
    .filter((m) => m.state === 'ready' && m.too_big === false && typeof m.id === 'string' && typeof m.label === 'string')
    .map((m) => ({
      id: m.id as string,
      label: m.label as string,
      tier: m.tier === 'medium' || m.tier === 'large' ? m.tier : 'small',
      supports_tools: m.supports_tools === true,
      context_tokens: typeof m.context_tokens === 'number' ? m.context_tokens : 0,
    }));
}
