import { createHash } from 'node:crypto';
import { AiClient, type ModelChatInput, type ModelChatResult } from '@0815software/platform-clients';
import type { ModelChoice, TierChoice } from '../shared/types.js';
import { t } from './language.js';
import { demoInterview } from './demo-interview.js';

/**
 * Where agents get their model: PS-04, where the admin approved the company's
 * models, or — only when no PS-04 is configured — the demo model.
 *
 * The demo model is deterministic and offline, so the module can be tried and
 * tested without any AI service, and it is labelled as a demo everywhere it
 * appears. It is NEVER a fallback: with PS-04 configured, a missing or failing
 * model fails the run with its reason (invariant 11). The id 0 means "the
 * demo model" and is accepted only when there is no PS-04.
 */

export const DEMO_MODEL_ID = 0;
export const DEMO_MODEL: ModelChoice = { id: DEMO_MODEL_ID, label: 'Demo model (no AI)', personal_data: true, supports_tools: true, demo: true };

/** A refusal the runner records as the run's reason. */
export class ModelError extends Error {}

export interface ModelGateway {
  /** True when backed by PS-04; false for the demo. */
  readonly real: boolean;
  models(): Promise<ModelChoice[]>;
  /** The classes with a model behind them; none for the demo, nor for a gateway that has no classes. */
  tiers?(): Promise<TierChoice[]>;
  chat(input: ModelChatInput): Promise<ModelChatResult>;
}

function minimal(schema: Record<string, unknown>): unknown {
  const type = Array.isArray(schema.type) ? (schema.type as string[]).find((x) => x !== 'null') : (schema.type as string | undefined);
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (type === 'string') return 'x';
  if (type === 'integer' || type === 'number') return typeof schema.minimum === 'number' ? schema.minimum : 0;
  if (type === 'boolean') return false;
  if (type === 'array') return [];
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const out: Record<string, unknown> = {};
  for (const name of (schema.required ?? []) as string[]) out[name] = minimal(props[name] ?? {});
  return out;
}

/**
 * The demo: calls the first tool once if it has any, then writes a short
 * Markdown report naming the goal and what the tools answered. Same input,
 * same output.
 */
export const demoGateway: ModelGateway = {
  real: false,
  async models() {
    return [DEMO_MODEL];
  },
  async tiers() {
    return [];
  },
  async chat(input) {
    if (input.model_id !== DEMO_MODEL_ID) throw new ModelError('No AI platform is configured — only the demo model is available');
    const last = input.messages[input.messages.length - 1];
    if (input.response_schema) {
      // The interview (server/interview.ts): a fixed script.
      const json = demoInterview(input.messages);
      return { id: 0, model_id: DEMO_MODEL_ID, provider: 'mock', model: 'demo', text: JSON.stringify(json), json, tool_calls: [], stop_reason: 'end', usage: { prompt_tokens: 0, completion_tokens: 0 }, cost_microcents: 0 };
    }
    const goal = input.messages.find((m) => m.role === 'user')?.content ?? '';
    const usage = { prompt_tokens: Math.ceil(JSON.stringify(input.messages).length / 4), completion_tokens: 40 };
    if (input.tools?.length && last?.role === 'user') {
      const tool = input.tools[0]!;
      return {
        id: 0,
        model_id: DEMO_MODEL_ID,
        provider: 'mock',
        model: 'demo',
        text: '',
        tool_calls: [{ id: 'call_1', name: tool.name, arguments: minimal(tool.input_schema) as Record<string, unknown> }],
        stop_reason: 'tool_calls',
        usage,
        cost_microcents: 0,
      };
    }
    const results = input.messages.filter((m) => m.role === 'tool').map((m) => m.content.slice(0, 400));
    const digest = createHash('sha256').update(JSON.stringify(input.messages)).digest('hex').slice(0, 8);
    // A report like any other: in the company's language (server/language.ts).
    const text = [
      `## ${t('Result (demo model)')}`,
      '',
      t('This is a sample answer written without AI. With an approved model in PS-04, the agent writes here.'),
      '',
      `**${t('Task:')}** ${goal.split('\n')[0]!.slice(0, 300)}`,
      ...(results.length ? ['', `**${t('Data from the connectors:')}**`, ...results.map((r) => `- ${r}`)] : []),
      '',
      `_${t('Checksum {digest}', { digest })}_`,
    ].join('\n');
    return { id: 0, model_id: DEMO_MODEL_ID, provider: 'mock', model: 'demo', text, tool_calls: [], stop_reason: 'end', usage, cost_microcents: 0 };
  },
};

export function ps04Gateway(baseUrl: string, serviceToken: string | undefined, timeoutSeconds = 180): ModelGateway {
  // A model call takes as long as the model needs; the runner is in the
  // background, so a generous limit costs nobody a waiting screen
  // (AI_TIMEOUT_SECONDS — a local model needs more).
  const client = new AiClient({ baseUrl, serviceToken, timeoutMs: timeoutSeconds * 1000 });
  return {
    real: true,
    async models() {
      const { models } = await client.models();
      return models.map((m) => ({ id: m.id, label: m.label, personal_data: m.personal_data, supports_tools: m.supports_tools, demo: false, local: m.kind === 'local' }));
    },
    async tiers() {
      const { tiers } = await client.tiers();
      return tiers
        .filter((t) => t.models.length > 0)
        .map((t) => ({ tier: t.tier, models: t.models.map((m) => m.label), local: t.models[0]!.kind === 'local' }));
    },
    async chat(input) {
      if (input.model_id === DEMO_MODEL_ID) throw new ModelError('The demo model is not available while PS-04 is connected — choose an approved model');
      return client.chatWithModel(input);
    },
  };
}
