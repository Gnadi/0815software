import { longFetch } from './long-fetch.js';

/**
 * The inference engine behind PS-14: Ollama (MIT), in a container of its own
 * that only PS-14 can reach (deploy: its own network, no published port).
 * Ollama has no authentication and will download, delete and run whatever it
 * is told; PS-14 is the part that decides what it is told.
 *
 * Everything engine-specific is in this file. Replacing Ollama with
 * llama.cpp's server or vLLM is a new implementation of `Engine`, and nothing
 * above it — PS-04, the modules — learns of it.
 */

export interface InstalledModel {
  name: string;
  digest: string;
  size: number;
}

/**
 * A model the engine holds in memory — by name only. The engine also reports
 * sizes and "VRAM", but on a CPU-only server it reported Gemma 4 at 0.45 GB
 * (it held 7.3 GB) and VRAM where there is no GPU, so PS-14 trusts the
 * catalogue's measured figure and the deployment's word about a GPU instead.
 */
export interface LoadedModel {
  name: string;
}

export interface EngineAnswer {
  status: number;
  body: Record<string, unknown>;
}

export interface Engine {
  version(): Promise<string>;
  installed(): Promise<InstalledModel[]>;
  loaded(): Promise<LoadedModel[]>;
  /** Download; resolves when the engine says it is done. `progress` gets 0..1. */
  pull(name: string, progress: (fraction: number) => void): Promise<void>;
  remove(name: string): Promise<void>;
  /** Load into memory without answering anything, so the first person does not wait for it. */
  load(name: string, opts: { keepAliveMinutes: number; contextTokens: number }): Promise<void>;
  /** Free the memory a model holds now, not when its keep-alive runs out. */
  unload(name: string): Promise<void>;
  chat(body: Record<string, unknown>, signal: AbortSignal): Promise<EngineAnswer>;
}

/** The engine answered, but not with what was asked: its status and what it said. */
export class EngineError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The engine could not be reached at all — not running, or still starting. */
export class EngineUnreachable extends Error {}

type Fetch = typeof globalThis.fetch;

export function ollamaEngine(baseUrl: string, opts: { timeoutMs: number; fetchImpl?: Fetch }): Engine {
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const url = (path: string) => `${baseUrl}${path}`;

  /** `slow`: the engine may compute for longer than Node's fetch waits (long-fetch.ts). */
  async function send(path: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal; timeoutMs?: number; slow?: boolean }): Promise<Response> {
    const signals = [AbortSignal.timeout(init.timeoutMs ?? 30_000), ...(init.signal ? [init.signal] : [])];
    try {
      const { method, headers, body } = init;
      const how = init.slow && !opts.fetchImpl ? longFetch : doFetch;
      return await how(url(path), { method, headers, body, signal: AbortSignal.any(signals) });
    } catch (err) {
      if ((err as Error).name === 'AbortError' || (err as Error).name === 'TimeoutError') throw err;
      throw new EngineUnreachable(`The engine at ${baseUrl} cannot be reached: ${(err as Error).message}`);
    }
  }

  async function json(path: string, init: Parameters<typeof send>[1] = {}): Promise<Record<string, unknown>> {
    const res = await send(path, init);
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new EngineError(res.status, `The engine answered HTTP ${res.status}${typeof body.error === 'string' ? `: ${body.error.slice(0, 300)}` : ''}`);
    return body;
  }

  const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  return {
    async version() {
      return String((await json('/api/version')).version ?? 'unknown');
    },
    async installed() {
      const body = await json('/api/tags');
      return ((body.models ?? []) as { name?: string; digest?: string; size?: number }[])
        .filter((m) => typeof m.name === 'string')
        .map((m) => ({ name: m.name!, digest: `sha256:${String(m.digest ?? '').replace(/^sha256:/, '')}`, size: Number(m.size ?? 0) }));
    },
    async loaded() {
      const body = await json('/api/ps');
      return ((body.models ?? []) as { name?: string }[]).filter((m) => typeof m.name === 'string').map((m) => ({ name: m.name! }));
    },
    async pull(name, progress) {
      // Several GB: hours on a slow line are possible, so the bound is generous,
      // and the stream is read to the end — the engine reports a failed
      // download in a line of the stream with HTTP 200.
      const res = await send('/api/pull', { ...post({ model: name, stream: true }), timeoutMs: 6 * 3_600_000 });
      if (!res.ok || !res.body) throw new EngineError(res.status, `The engine refused the download: HTTP ${res.status}`);
      const decoder = new TextDecoder();
      let buffered = '';
      let lastStatus = '';
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffered += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, nl).trim();
          buffered = buffered.slice(nl + 1);
          if (!line) continue;
          const event = JSON.parse(line) as { status?: string; error?: string; total?: number; completed?: number };
          if (event.error) throw new EngineError(502, `The download failed: ${event.error.slice(0, 300)}`);
          if (event.status) lastStatus = event.status;
          if (event.total && event.completed !== undefined) progress(Math.min(1, event.completed / event.total));
        }
      }
      if (lastStatus !== 'success') throw new EngineError(502, `The download ended without success (last: ${lastStatus || 'nothing'})`);
    },
    async remove(name) {
      const res = await send('/api/delete', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: name }) });
      if (!res.ok && res.status !== 404) throw new EngineError(res.status, `The engine refused to delete ${name}: HTTP ${res.status}`);
    },
    async load(name, { keepAliveMinutes, contextTokens }) {
      await json('/api/generate', { ...post({ model: name, keep_alive: `${keepAliveMinutes}m`, options: { num_ctx: contextTokens } }), timeoutMs: Math.max(600_000, opts.timeoutMs), slow: true });
    },
    async unload(name) {
      await json('/api/generate', { ...post({ model: name, keep_alive: 0 }), timeoutMs: 60_000 });
    },
    async chat(body, signal) {
      const res = await send('/api/chat', { ...post(body), signal, timeoutMs: opts.timeoutMs, slow: true });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    },
  };
}
