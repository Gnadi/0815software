/**
 * Outbound resilience (copy-in, dependency-free). Wraps any fetch-like function
 * so transient upstream failures — HTTP 429 and 5xx — are retried with
 * exponential backoff, honoring a numeric `Retry-After` header when the
 * response exposes one. Applied to the real vendor adapters only; injected
 * test fetches are never wrapped, so unit tests stay deterministic.
 *
 * A 502 or 504 does not say whether the other side carried the request out:
 * repeated blindly, one order became three. So a 5xx is retried only for what
 * may arrive twice — a GET or HEAD, a request that carries an
 * `Idempotency-Key`, or a wrapper told that nothing it sends changes anything
 * (`repeatable`: asking a model — but not after a 504: what took too long
 * once takes as long again). A 429 was turned away at the door and is
 * retried for every method.
 */

interface RetryableResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
}
type FetchLikeFn<R extends RetryableResponse> = (url: string, init: never) => Promise<R>;

export interface RetryConfig {
  /** Extra attempts after the first (default 2 → up to 3 calls). */
  retries?: number;
  /** Base backoff, doubled each attempt (default 250ms). */
  baseDelayMs?: number;
  /** Backoff ceiling (default 5000ms). */
  maxDelayMs?: number;
  /** Nothing sent through this fetch changes anything there: a POST may be repeated too. */
  repeatable?: boolean;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** May this request reach the other side twice? */
function mayRepeat(init: { method?: string; headers?: Record<string, string> } | undefined): boolean {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return true;
  return Object.keys(init?.headers ?? {}).some((name) => name.toLowerCase() === 'idempotency-key');
}

export function withRetry<R extends RetryableResponse, F extends FetchLikeFn<R>>(fetchImpl: F, cfg: RetryConfig = {}): F {
  const retries = cfg.retries ?? 2;
  const base = cfg.baseDelayMs ?? 250;
  const max = cfg.maxDelayMs ?? 5000;
  const sleep = cfg.sleep ?? defaultSleep;
  const wrapped = async (url: string, init: never): Promise<R> => {
    const repeatable = cfg.repeatable === true || mayRepeat(init);
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(url, init);
      const transient = res.status === 429 || (repeatable && res.status >= 500 && !(cfg.repeatable && res.status === 504));
      if (!transient || attempt >= retries) return res;
      const retryAfter = res.headers?.get?.('retry-after');
      const wait =
        retryAfter && /^\d+$/.test(retryAfter)
          ? Math.min(max, Number(retryAfter) * 1000)
          : Math.min(max, base * 2 ** attempt);
      await sleep(wait);
    }
  };
  return wrapped as unknown as F;
}
