import type Database from 'better-sqlite3';
import { nowIso } from './auth.js';
import { EngineUnreachable, type Engine } from './engine.js';
import { DomainError, fail, failValidation } from './errors.js';
import type { Models } from './models.js';
import type { Queue } from './queue.js';
import type { FieldError, Priority } from '../shared/types.js';

/**
 * One answer from a local model.
 *
 * The request is the engine's own chat shape (Ollama's `/api/chat`), so PS-04
 * talks to PS-14 with the adapter it already has. What PS-14 adds on the way:
 *
 *  - **Only catalogue models, as the catalogue says.** Context length and
 *    thinking come from the entry, never from the caller: a caller that asks
 *    for a bigger context gets the memory figure PS-14 checked, not one it did
 *    not.
 *  - **Too long is a 422, not a shortened question.** The engine silently
 *    drops the start of a conversation that does not fit its context — the
 *    system prompt and the tool list first — and answers as if nothing
 *    happened. PS-14 estimates the length and refuses instead.
 *  - **The same start, byte for byte.** On a CPU most of the time goes into
 *    reading the input, and in an agent run the system prompt and the tool
 *    list are the same at every step. The engine reuses what it read last time
 *    only if the start of the prompt is identical, so tools are sent sorted by
 *    name with their keys sorted: a caller that builds them in another order
 *    does not throw the reuse away.
 *  - **A structured answer is forced, not hoped for.** A `format` schema goes
 *    to the engine, which then can only produce JSON in that shape.
 *  - **Nothing of the conversation is kept.** The call log holds who, which
 *    model, how long and how many tokens — never a message.
 */

export const callsSchema = `
  CREATE TABLE IF NOT EXISTS calls (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    at                TEXT    NOT NULL,
    caller            TEXT    NOT NULL,
    on_behalf_of      TEXT,
    model             TEXT    NOT NULL,
    priority          TEXT    NOT NULL,
    queue_ms          INTEGER NOT NULL,
    duration_ms       INTEGER NOT NULL,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    eval_ms           INTEGER NOT NULL DEFAULT 0,
    outcome           TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS calls_at ON calls (at);
  CREATE INDEX IF NOT EXISTS calls_model ON calls (model, outcome, id);
`;

export interface ChatContext {
  db: Database.Database;
  engine: Engine;
  models: Models;
  queue: Queue;
  keepAliveMinutes: number;
  now: () => number;
}

/** Characters per token, low on purpose: German text and JSON schemas pack fewer characters into a token than English prose. */
const CHARS_PER_TOKEN = 3.2;
/** Room kept for the answer when the caller sets no limit. */
const DEFAULT_ANSWER_TOKENS = 1024;

/** Sorted keys, recursively — arrays keep their order (a schema's `required`, an `enum`). */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

function readMessages(raw: unknown, errors: FieldError[]): Record<string, unknown>[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 500) {
    errors.push({ field: 'messages', message: 'must be a list of 1 to 500 messages' });
    return [];
  }
  return raw.map((m, i) => {
    const o = (m ?? {}) as Record<string, unknown>;
    if (!['system', 'user', 'assistant', 'tool'].includes(o.role as string)) errors.push({ field: `messages[${i}]`, message: 'role must be system, user, assistant or tool' });
    if (typeof o.content !== 'string') errors.push({ field: `messages[${i}]`, message: 'content must be text' });
    if (o.tool_calls !== undefined && !Array.isArray(o.tool_calls)) errors.push({ field: `messages[${i}]`, message: 'tool_calls must be a list' });
    if (o.images !== undefined) errors.push({ field: `messages[${i}]`, message: 'no catalogue model takes images' });
    const out: Record<string, unknown> = { role: o.role, content: o.content };
    if (o.tool_calls !== undefined) out.tool_calls = o.tool_calls;
    if (typeof o.tool_name === 'string') out.tool_name = o.tool_name;
    return out;
  });
}

function readTools(raw: unknown, errors: FieldError[]): Record<string, unknown>[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > 128) {
    errors.push({ field: 'tools', message: 'must be a list of at most 128 tools' });
    return undefined;
  }
  const names = new Set<string>();
  raw.forEach((t, i) => {
    const name = (t as { function?: { name?: unknown } } | null)?.function?.name;
    if (typeof name !== 'string' || name === '') errors.push({ field: `tools[${i}]`, message: 'needs function.name' });
    else if (names.has(name)) errors.push({ field: `tools[${i}]`, message: `name "${name}" is used twice` });
    else names.add(name);
  });
  // The caller refuses the request for them; without a name there is nothing to sort by.
  if (errors.length > 0) return undefined;
  return (raw as Record<string, unknown>[])
    .map((t) => canonical(t) as Record<string, unknown>)
    .sort((a, b) => String((a.function as { name: string }).name).localeCompare(String((b.function as { name: string }).name)));
}

function readPriority(raw: unknown, errors: FieldError[]): Priority {
  if (raw === undefined || raw === '') return 'interactive';
  if (raw === 'interactive' || raw === 'background') return raw;
  errors.push({ field: 'priority', message: 'must be interactive or background' });
  return 'interactive';
}

export interface ChatInput {
  caller: string;
  onBehalfOf: string | null;
  priorityHeader: string | undefined;
  body: Record<string, unknown>;
  signal: AbortSignal;
}

export async function runChat(ctx: ChatContext, input: ChatInput): Promise<{ answer: Record<string, unknown>; queueMs: number }> {
  const b = input.body;
  const errors: FieldError[] = [];
  if (typeof b.model !== 'string' || b.model === '') errors.push({ field: 'model', message: 'is a catalogue id or engine name' });
  const messages = readMessages(b.messages, errors);
  const tools = readTools(b.tools, errors);
  const format = b.format;
  if (format !== undefined && format !== 'json' && (typeof format !== 'object' || format === null || Array.isArray(format))) {
    errors.push({ field: 'format', message: 'is "json" or a JSON Schema object' });
  }
  if (format !== undefined && tools?.length) errors.push({ field: 'format', message: 'send tools or format, not both' });
  const options = (b.options ?? {}) as Record<string, unknown>;
  const numPredict = options.num_predict;
  if (numPredict !== undefined && !(Number.isInteger(numPredict) && (numPredict as number) >= 1 && (numPredict as number) <= 32_768)) {
    errors.push({ field: 'options.num_predict', message: 'must be a whole number from 1 to 32768' });
  }
  const temperature = options.temperature;
  if (temperature !== undefined && !(typeof temperature === 'number' && temperature >= 0 && temperature <= 2)) {
    errors.push({ field: 'options.temperature', message: 'must be from 0 to 2' });
  }
  const priority = readPriority(input.priorityHeader ?? b.priority, errors);
  if (errors.length) failValidation(errors);

  let entry;
  try {
    entry = await ctx.models.usable(b.model as string);
  } catch (err) {
    if (err instanceof EngineUnreachable) fail(503, err.message);
    throw err;
  }
  const answerRoom = Math.min((numPredict as number | undefined) ?? DEFAULT_ANSWER_TOKENS, Math.floor(entry.context_tokens / 2));
  const estimate = Math.ceil(JSON.stringify(messages).length / CHARS_PER_TOKEN + (tools ? JSON.stringify(tools).length / CHARS_PER_TOKEN : 0));
  if (estimate + answerRoom > entry.context_tokens) {
    fail(422, `The conversation is about ${estimate} tokens; ${entry.label} reads ${entry.context_tokens}, with ${answerRoom} kept for the answer — shorten it or offer fewer tools`, [
      { field: 'messages', message: `about ${estimate} tokens, at most ${entry.context_tokens - answerRoom}` },
    ]);
  }

  const engineBody: Record<string, unknown> = {
    model: entry.engine_model,
    messages,
    stream: false,
    think: entry.think,
    keep_alive: `${ctx.keepAliveMinutes}m`,
    options: {
      num_ctx: entry.context_tokens,
      ...(numPredict !== undefined ? { num_predict: numPredict } : { num_predict: DEFAULT_ANSWER_TOKENS }),
      ...(temperature !== undefined ? { temperature } : {}),
    },
  };
  if (tools?.length) engineBody.tools = tools;
  if (format !== undefined) engineBody.format = format;

  const queueKey = input.onBehalfOf ?? input.caller;
  const log = (outcome: string, queueMs: number, started: number, answer?: Record<string, unknown>) =>
    ctx.db
      .prepare(
        `INSERT INTO calls (at, caller, on_behalf_of, model, priority, queue_ms, duration_ms, prompt_tokens, completion_tokens, eval_ms, outcome)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nowIso(ctx.now()),
        input.caller,
        input.onBehalfOf,
        entry.id,
        priority,
        queueMs,
        Date.now() - started,
        Number(answer?.prompt_eval_count ?? 0),
        Number(answer?.eval_count ?? 0),
        Math.round(Number(answer?.eval_duration ?? 0) / 1e6),
        outcome,
      );

  const queued = Date.now();
  let started = queued;
  let queueMs = 0;
  try {
    const { result } = await ctx.queue.run(
      queueKey,
      priority,
      async () => {
        started = Date.now();
        queueMs = started - queued;
        await ctx.models.makeRoom(entry);
        return ctx.engine.chat(engineBody, input.signal);
      },
      input.signal,
    );
    if (result.status !== 200) {
      log('engine_error', queueMs, started, result.body);
      const said = typeof result.body.error === 'string' ? `: ${result.body.error.slice(0, 300)}` : '';
      fail(502, `The engine answered HTTP ${result.status}${said}`);
    }
    log('ok', queueMs, started, result.body);
    return { answer: result.body, queueMs };
  } catch (err) {
    // Refused before computing (429, gone while waiting) or already logged above.
    if (err instanceof DomainError) throw err;
    if (err instanceof EngineUnreachable) {
      log('unreachable', queueMs, started);
      fail(503, err.message);
    }
    if ((err as Error).name === 'TimeoutError') {
      log('timeout', queueMs, started);
      fail(504, `${entry.label} took longer than ENGINE_TIMEOUT_SECONDS allows`);
    }
    if ((err as Error).name === 'AbortError') {
      log('cancelled', queueMs, started);
      fail(499, 'The caller went away');
    }
    throw err;
  }
}

/** Output tokens per second per model over its last 50 good calls — derived, never stored. */
export function speeds(db: Database.Database): { model: string; tokens_per_second: number; calls: number }[] {
  const rows = db
    .prepare(
      `SELECT model, SUM(completion_tokens) AS tokens, SUM(eval_ms) AS ms, COUNT(*) AS calls FROM (
         SELECT model, completion_tokens, eval_ms, ROW_NUMBER() OVER (PARTITION BY model ORDER BY id DESC) AS rn
         FROM calls WHERE outcome = 'ok' AND eval_ms > 0
       ) WHERE rn <= 50 GROUP BY model ORDER BY model`,
    )
    .all() as { model: string; tokens: number; ms: number; calls: number }[];
  return rows.map((r) => ({ model: r.model, tokens_per_second: Math.round((r.tokens / r.ms) * 10_000) / 10, calls: r.calls }));
}

export function pruneCalls(db: Database.Database, retentionDays: number, now: number): number {
  return db.prepare('DELETE FROM calls WHERE at < ?').run(nowIso(now - retentionDays * 86_400_000)).changes;
}
