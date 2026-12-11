import { EngineUnreachable, type Engine, type EngineAnswer, type InstalledModel } from '../server/engine.js';

/**
 * An engine for the suites: it holds what it was told to download, records
 * every chat body it received, and answers with what the test scripted.
 */
export class FakeEngine implements Engine {
  installedModels: InstalledModel[] = [];
  loadedModels: { name: string }[] = [];
  unloaded: string[] = [];
  chats: Record<string, unknown>[] = [];
  loads: { name: string; contextTokens: number }[] = [];
  removed: string[] = [];
  down = false;
  /** What a pull of a name leaves installed; unset, the digest the test passes to `pullAs`. */
  pullDigest = new Map<string, string>();
  pullError: string | null = null;
  /** Each chat waits for this before answering, so a test can hold calls in flight. */
  gate: Promise<void> = Promise.resolve();
  answer: (body: Record<string, unknown>) => EngineAnswer = () => ({
    status: 200,
    body: { message: { role: 'assistant', content: 'Hallo' }, done_reason: 'stop', prompt_eval_count: 12, eval_count: 3, eval_duration: 300_000_000 },
  });

  private check() {
    if (this.down) throw new EngineUnreachable('The engine at http://engine.test cannot be reached: connection refused');
  }
  install(name: string, digest: string) {
    this.installedModels.push({ name, digest, size: 1 });
  }
  async version() {
    this.check();
    return '0.40.21';
  }
  async installed() {
    this.check();
    return [...this.installedModels];
  }
  async loaded() {
    this.check();
    return [...this.loadedModels];
  }
  async pull(name: string, progress: (f: number) => void) {
    this.check();
    progress(0.5);
    if (this.pullError) throw new Error(this.pullError);
    this.install(name, this.pullDigest.get(name) ?? 'sha256:unknown');
  }
  async remove(name: string) {
    this.removed.push(name);
    this.installedModels = this.installedModels.filter((m) => m.name !== name);
  }
  async load(name: string, opts: { contextTokens: number }) {
    this.check();
    this.loads.push({ name, contextTokens: opts.contextTokens });
    this.loadedModels = [...this.loadedModels.filter((m) => m.name !== name), { name }];
  }
  async unload(name: string) {
    this.unloaded.push(name);
    this.loadedModels = this.loadedModels.filter((m) => m.name !== name);
  }
  async chat(body: Record<string, unknown>, signal: AbortSignal) {
    this.check();
    this.chats.push(body);
    // Like the engine: answering loads the model, beside whatever is loaded.
    if (!this.loadedModels.some((m) => m.name === body.model)) this.loadedModels.push({ name: String(body.model) });
    await this.gate;
    if (signal.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    return this.answer(body);
  }
}
