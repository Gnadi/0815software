import type { ConnectionKind, ExtractRequest, FieldError, ExtractResult, ModelChatResponse, ProviderName, Tier, WireMessage } from '../shared/types.js';
import { isProvider, isTier } from '../shared/types.js';
import { resolveChatProvider, type ChatConfig } from './chat.js';
import { DomainError } from './errors.js';
import { DEFAULT_PROVIDER_TIMEOUT_MS, timedFetch, type FetchLike } from './providers/index.js';
import { ANTHROPIC_MAX_TOKENS } from './providers/wire.js';
import { schemaProblem, type Schema } from './schema.js';

/**
 * A model reads a text or a picture into the fields the caller's JSON Schema
 * names — nothing more. PS-04 knows no invoice, delivery note or contract:
 * what a document means, which fields it has and how they are checked is the
 * caller's (PS-15 Document Reading for supplier invoices). What PS-04 adds is
 * what it adds to every model call: which model, by class or by name, the
 * approvals, the budget, the personal-data rule and the call log.
 *
 * A document is personal data unless the caller says otherwise, and its text
 * never enters the call log — tokens, cost and routing do.
 */

export interface ExtractConfig {
  chat: ChatConfig;
  fetchImpl?: FetchLike;
  /** A call to the class's models (models.ts runModelChat); the schema forces the answer's shape. */
  byClass?: (tier: Tier, messages: WireMessage[], schema: Schema, personalData: boolean) => Promise<ModelChatResponse>;
}

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_TEXT = 100_000;
const MAX_INSTRUCTIONS = 20_000;
const PICTURE_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** The body as it came over the wire, held to ExtractRequest — or every problem at once. */
export function readExtractRequest(b: Record<string, unknown>): ExtractRequest {
  const errors: FieldError[] = [];
  const instructions = typeof b.instructions === 'string' ? b.instructions.trim() : '';
  if (instructions === '') errors.push({ field: 'instructions', message: 'say what to read, and how' });
  else if (instructions.length > MAX_INSTRUCTIONS) errors.push({ field: 'instructions', message: `must be at most ${MAX_INSTRUCTIONS} characters` });
  const problem = b.schema === undefined ? 'is required: the fields to read, as a JSON Schema object' : schemaProblem(b.schema);
  if (problem) errors.push({ field: 'schema', message: problem });

  const text = typeof b.text === 'string' && b.text.trim() !== '' ? b.text : undefined;
  const content = typeof b.content_base64 === 'string' && b.content_base64 !== '' ? b.content_base64 : undefined;
  if ((text === undefined) === (content === undefined)) errors.push({ field: 'text', message: 'send the text or the picture (content_base64), one of them' });
  if (text !== undefined && text.length > MAX_TEXT) errors.push({ field: 'text', message: `must be at most ${MAX_TEXT} characters` });
  const contentType = typeof b.content_type === 'string' ? b.content_type : undefined;
  if (content !== undefined) {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(content)) errors.push({ field: 'content_base64', message: 'is not base64' });
    if (!contentType || !PICTURE_TYPES.has(contentType)) errors.push({ field: 'content_type', message: `must be one of ${[...PICTURE_TYPES].join(', ')}` });
  }

  const tier = b.tier;
  const provider = b.provider;
  if (tier !== undefined && provider !== undefined) errors.push({ field: 'tier', message: 'send provider or tier, not both' });
  else if (tier === undefined && provider === undefined) errors.push({ field: 'tier', message: 'name a class (tier) or a provider to read with' });
  if (tier !== undefined && !isTier(tier)) errors.push({ field: 'tier', message: 'must be small, medium or large' });
  if (provider !== undefined && (typeof provider !== 'string' || !isProvider(provider) || provider === 'mock')) {
    errors.push({ field: 'provider', message: 'is not a provider that can read' });
  }
  if (b.personal_data !== undefined && typeof b.personal_data !== 'boolean') errors.push({ field: 'personal_data', message: 'must be true or false' });
  if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);

  return {
    instructions,
    schema: b.schema as Schema,
    ...(text !== undefined ? { text } : { content_base64: content!, content_type: contentType! }),
    ...(tier !== undefined ? { tier: tier as Tier } : { provider: provider as ProviderName }),
    personal_data: b.personal_data !== false,
  };
}

/** The first JSON object in an answer; null when there is none to be had. */
export function jsonObjectIn(answer: string): Record<string, unknown> | null {
  const json = /\{[\s\S]*\}/.exec(answer)?.[0];
  if (!json) return null;
  try {
    const value = JSON.parse(json) as unknown;
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * A vendor by name sees no schema it must keep to, so the schema goes into
 * the instructions; the answer is still parsed, never trusted to be JSON.
 */
const withSchema = (req: ExtractRequest) => `${req.instructions}\n\nAnswer with ONE JSON object, nothing else, valid against this JSON Schema:\n${JSON.stringify(req.schema)}`;

async function anthropicVision(cfg: ExtractConfig, req: ExtractRequest): Promise<{ text: string; model: string }> {
  const model = cfg.chat.anthropicModel;
  const data = Buffer.from(req.content_base64!, 'base64');
  if (data.length === 0) throw new DomainError(422, 'The picture is empty');
  if (data.length > MAX_BYTES) throw new DomainError(413, `The picture is larger than ${MAX_BYTES / 1024 / 1024} MB`);
  const source = { type: 'base64', media_type: req.content_type, data: data.toString('base64') };
  const block = req.content_type === 'application/pdf' ? { type: 'document', source } : { type: 'image', source };
  const res = await (cfg.fetchImpl ?? timedFetch(cfg.chat.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS))('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': cfg.chat.anthropicApiKey!, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: ANTHROPIC_MAX_TOKENS, system: withSchema(req), messages: [{ role: 'user', content: [block, { type: 'text', text: 'Read this document.' }] }] }),
  });
  if (!res.ok) throw new DomainError(502, `The vision model answered HTTP ${res.status}`);
  const body = (await res.json()) as { content?: { type: string; text?: string }[]; stop_reason?: string };
  if (body.stop_reason === 'refusal') throw new DomainError(502, 'The vision model declined to read this document');
  if (body.stop_reason === 'max_tokens') throw new DomainError(502, 'The vision model’s answer was cut off — the document may be too long');
  return { text: (body.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join(''), model };
}

export async function extract(cfg: ExtractConfig, req: ExtractRequest): Promise<ExtractResult> {
  if (req.tier !== undefined) {
    // A class is the models PS-04 routes by — text in, text out. A picture
    // sent to one would be dropped by the model's connection, and the answer
    // would be invented from the instructions alone.
    if (req.content_base64 !== undefined) {
      throw new DomainError(422, 'The models of a class read text only — a scan or a photo takes a vision model: send provider "anthropic" with ANTHROPIC_API_KEY configured');
    }
    if (!cfg.byClass) throw new DomainError(422, 'Reading by class is not available on this AI platform');
    const messages: WireMessage[] = [
      { role: 'system', content: req.instructions },
      { role: 'user', content: req.text! },
    ];
    const answer = await cfg.byClass(req.tier, messages, req.schema, req.personal_data !== false);
    const data = answer.json !== undefined && typeof answer.json === 'object' && answer.json !== null && !Array.isArray(answer.json) ? (answer.json as Record<string, unknown>) : jsonObjectIn(answer.text);
    return { data, provider: answer.provider, model: answer.model, ...(answer.routing ? { routing: answer.routing } : {}) };
  }

  const wanted = req.provider!;
  const chosen = resolveChatProvider(wanted, cfg.chat);
  // An unconfigured vendor falls back to the mock in chat; here that would
  // hand back invented fields, so it is said out loud instead.
  if (chosen.provider.name !== wanted) throw new DomainError(422, `The provider ${wanted} is not configured on this AI platform`);
  if (req.content_base64 !== undefined) {
    if (wanted !== 'anthropic') throw new DomainError(422, 'Reading a scan or a photo takes a vision model: send provider "anthropic" with ANTHROPIC_API_KEY configured');
    const answer = await anthropicVision(cfg, req);
    return { data: jsonObjectIn(answer.text), provider: 'anthropic' as ConnectionKind, model: answer.model };
  }
  const answer = await chosen.provider.chat(
    [
      { role: 'system', content: withSchema(req) },
      { role: 'user', content: req.text! },
    ],
    chosen.model,
  );
  return { data: jsonObjectIn(answer.text), provider: wanted, model: chosen.model };
}
