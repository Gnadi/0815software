import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

/**
 * `fetch` for answers that take long to begin (copy-in, dependency-free;
 * deploy/test/service-copies.test.ts keeps the copies identical).
 *
 * Node's own fetch gives up after 300 seconds without a response header, and
 * nothing but another HTTP library changes that. A model on a CPU answers only
 * once it has finished, so every limit an operator set above five minutes was
 * silently five minutes, reported as "cannot be reached". node:http has no
 * such limit: only the caller's `signal` ends the wait.
 *
 * It does what a call between services needs and no more: one request, no
 * redirect followed, the whole answer read into memory.
 */
const MAX_ANSWER_BYTES = 64 * 1024 * 1024;

export interface LongFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal | null;
}

export function longFetch(url: string, init: LongFetchInit = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const signal = init.signal ?? undefined;
    // Rejected with the signal's own reason, as fetch does: a TimeoutError is told from a caller that went away.
    const failed = (err: unknown) => reject(signal?.aborted ? signal.reason : new TypeError('fetch failed', { cause: err }));
    const target = new URL(url);
    const headers: Record<string, string> = { ...init.headers };
    if (init.body !== undefined) headers['content-length'] = String(Buffer.byteLength(init.body));
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(target, { method: init.method ?? 'GET', headers, signal }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) res.destroy(new Error('The answer is too large'));
        else chunks.push(chunk);
      });
      res.on('error', failed);
      res.on('end', () => {
        const status = res.statusCode ?? 502;
        const answered = new Headers();
        for (const [name, value] of Object.entries(res.headers)) if (value !== undefined) answered.set(name, Array.isArray(value) ? value.join(', ') : value);
        const empty = status === 204 || status === 205 || status === 304;
        resolve(new Response(empty ? null : Buffer.concat(chunks), { status, headers: answered }));
      });
    });
    req.on('error', failed);
    // A dead peer still ends it: the connection is probed while nothing is said.
    req.setSocketKeepAlive(true, 60_000);
    req.end(init.body);
  });
}
