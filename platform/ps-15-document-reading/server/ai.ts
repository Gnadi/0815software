import type { Routing, Tier } from '../shared/types.js';
import { DomainError } from './errors.js';
import { longFetch } from './long-fetch.js';

/**
 * PS-04 AI Platform, as this service needs it: one call, `POST /api/extract`
 * (scope `extract`). PS-04 decides which model may read the document —
 * approvals, budget, personal data — and keeps the call log without the
 * text. This service never talks to a model vendor or to PS-14 itself.
 */

export interface ExtractCall {
  instructions: string;
  schema: Record<string, unknown>;
  text?: string;
  content_base64?: string;
  content_type?: string;
  tier?: Tier;
  provider?: string;
  personal_data: boolean;
}

export interface ExtractAnswer {
  data: Record<string, unknown> | null;
  provider: string;
  model: string | null;
  routing?: Routing;
}

export interface AiPlatform {
  extract(call: ExtractCall): Promise<ExtractAnswer>;
}

export type AiFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * PS-04's refusal is passed on as it is — 422 for a scan a class cannot see,
 * 409 when no model may read personal data — so the person learns what to
 * change. Its outage is a 502 that says so: the module then lets the person
 * type the bill, as before there was any reading.
 */
export function aiPlatform(baseUrl: string, token: string | null, timeoutMs: number, doFetch: AiFetch = longFetch): AiPlatform {
  const url = `${baseUrl.replace(/\/+$/, '')}/api/extract`;
  return {
    async extract(call) {
      let res;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token ? { 'x-service-token': token } : {}) },
          body: JSON.stringify(call),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if ((err as Error).name === 'TimeoutError') throw new DomainError(504, `The AI platform took longer than AI_TIMEOUT_SECONDS allows (${Math.round(timeoutMs / 1000)} s)`);
        throw new DomainError(502, `The AI platform is unreachable: ${err instanceof Error ? err.message : String(err)}`);
      }
      const body = (await res.json().catch(() => ({}))) as Partial<ExtractAnswer> & { error?: string; details?: unknown };
      if (!res.ok) {
        const message = typeof body.error === 'string' ? body.error : `The AI platform answered HTTP ${res.status}`;
        if (res.status >= 500) throw new DomainError(502, message);
        // 401/403 is this service's own token, not the caller's mistake.
        if (res.status === 401 || res.status === 403) throw new DomainError(502, `The AI platform refused this service (HTTP ${res.status}) — check PLATFORM_SERVICE_TOKEN and PS-04's SERVICE_CALLERS`);
        throw new DomainError(res.status, message, Array.isArray(body.details) ? (body.details as { field: string; message: string }[]) : []);
      }
      const data = body.data !== undefined && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : null;
      return { data, provider: typeof body.provider === 'string' ? body.provider : 'unknown', model: typeof body.model === 'string' ? body.model : null, ...(body.routing ? { routing: body.routing } : {}) };
    },
  };
}
