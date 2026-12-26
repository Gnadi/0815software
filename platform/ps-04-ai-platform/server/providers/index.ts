import { longFetch } from '../long-fetch.js';
import type { ChatMessage, ProviderName, Usage } from '../../shared/types.js';

export interface ChatResult {
  text: string;
  usage: Usage;
}

export interface ChatProvider {
  name: ProviderName;
  chat(messages: ChatMessage[], model: string): Promise<ChatResult>;
}

/** Injectable HTTP client (returns the parsed JSON body) so tests stay offline. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/**
 * How long one vendor call may take. Generous because a long completion on a
 * local model legitimately takes a while; bounded because a provider that
 * never answers would otherwise hold the request — and its caller — open
 * forever. PROVIDER_TIMEOUT_SECONDS changes it (config.ts): a 7B model on a
 * few CPU cores needs more than two minutes for a report.
 */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 120_000;

export function timedFetch(timeoutMs: number): FetchLike {
  return async (url, init) => {
    // Not Node's fetch: it gives up after 300 s, whatever the limit here (long-fetch.ts).
    const res = await longFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.ok, status: res.status, json: () => res.json() };
  };
}

export const defaultFetch: FetchLike = timedFetch(DEFAULT_PROVIDER_TIMEOUT_MS);

/** Rough token estimate — deterministic, provider-agnostic (~4 chars/token). */
export function approxTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}
