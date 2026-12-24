import type Database from 'better-sqlite3';
import { nowIso } from './auth.js';
import { CATALOG, catalogEntry } from './catalog.js';
import type { Engine, InstalledModel } from './engine.js';
import { fail } from './errors.js';
import type { CatalogEntry, ModelView } from '../shared/types.js';

/**
 * The catalogue on this server: which entries are downloaded, which one is
 * loaded, and the record of who installed or removed what.
 *
 * The state is read from the engine each time, not kept here: a model someone
 * deleted with the engine's own tools is "missing", whatever a table says.
 * Only what the engine cannot know — a download in progress, why one failed —
 * lives in memory, and the record of admin actions in `model_events`, which
 * triggers keep append-only.
 */

export const modelEventsSchema = `
  CREATE TABLE IF NOT EXISTS model_events (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    at     TEXT NOT NULL,
    actor  TEXT NOT NULL,
    action TEXT NOT NULL,
    model  TEXT NOT NULL,
    detail TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS model_events_no_update BEFORE UPDATE ON model_events
    BEGIN SELECT RAISE(ABORT, 'model_events is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS model_events_no_delete BEFORE DELETE ON model_events
    BEGIN SELECT RAISE(ABORT, 'model_events is append-only'); END;
`;

export interface ModelsOptions {
  db: Database.Database;
  engine: Engine;
  memoryMb: number;
  defaultModel: string | null;
  keepAliveMinutes: number;
  now: () => number;
}

export class Models {
  /** Downloads in progress: id -> fraction done. */
  private readonly downloading = new Map<string, number>();
  /** Why the last download of an id failed, until the next attempt. */
  private readonly failures = new Map<string, string>();

  constructor(private readonly opts: ModelsOptions) {}

  private record(actor: string, action: string, model: string, detail: Record<string, unknown>): void {
    this.opts.db
      .prepare('INSERT INTO model_events (at, actor, action, model, detail) VALUES (?, ?, ?, ?, ?)')
      .run(nowIso(this.opts.now()), actor, action, model, JSON.stringify(detail));
  }

  events(limit: number, offset: number) {
    const rows = this.opts.db.prepare('SELECT * FROM model_events ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset) as {
      id: number;
      at: string;
      actor: string;
      action: string;
      model: string;
      detail: string;
    }[];
    const { n } = this.opts.db.prepare('SELECT COUNT(*) AS n FROM model_events').get() as { n: number };
    return { events: rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) as unknown })), total: n, limit, offset };
  }

  tooBig(entry: CatalogEntry): boolean {
    return entry.ram_mb > this.opts.memoryMb;
  }

  private view(entry: CatalogEntry, installed: InstalledModel[], loaded: Set<string>): ModelView {
    const found = installed.find((m) => m.name === entry.engine_model);
    const failure = this.failures.get(entry.id) ?? null;
    let state: ModelView['state'];
    let problem: string | null = null;
    if (this.downloading.has(entry.id)) state = 'downloading';
    else if (found && found.digest === entry.digest) state = 'ready';
    else if (found) {
      state = 'wrong_digest';
      problem = `The engine holds ${found.digest}, the catalogue pins ${entry.digest}`;
    } else if (failure) {
      state = 'failed';
      problem = failure;
    } else state = 'missing';
    return {
      ...entry,
      state,
      problem,
      too_big: this.tooBig(entry),
      loaded: loaded.has(entry.engine_model),
      default: entry.id === this.opts.defaultModel,
    };
  }

  /** The catalogue with each entry's state on this server. An unreachable engine throws. */
  async list(): Promise<ModelView[]> {
    const [installed, loaded] = await Promise.all([this.opts.engine.installed(), this.opts.engine.loaded()]);
    const names = new Set(loaded.map((m) => m.name));
    return CATALOG.map((entry) => this.view(entry, installed, names));
  }

  downloadProgress(id: string): number | null {
    return this.downloading.get(id) ?? null;
  }

  /** The entry a call may use right now — downloaded, the right weights, and it fits — or the reason not. */
  async usable(idOrName: string): Promise<CatalogEntry> {
    const entry = catalogEntry(idOrName);
    if (!entry) fail(404, `"${idOrName}" is not in the catalogue of local models`);
    if (this.tooBig(entry)) {
      fail(409, `${entry.label} needs ${entry.ram_mb} MB of memory; the engine has ${this.opts.memoryMb} MB — choose a smaller model or give the server more memory`);
    }
    if (this.downloading.has(entry.id)) fail(409, `${entry.label} is still downloading (${Math.round((this.downloading.get(entry.id) ?? 0) * 100)} %)`);
    const found = (await this.opts.engine.installed()).find((m) => m.name === entry.engine_model);
    if (!found) fail(409, `${entry.label} is not installed on this server`);
    if (found.digest !== entry.digest) fail(409, `${entry.label} on this server is not the version the catalogue pins — reinstall it`);
    return entry;
  }

  /**
   * Whether the last download of an entry brought other weights than the ones
   * pinned now. That is no passing fault — the tag was republished — so it is
   * read from the record, which a restart does not forget.
   */
  gotOtherWeights(id: string): boolean {
    const entry = catalogEntry(id);
    const last = this.opts.db.prepare("SELECT action, detail FROM model_events WHERE model = ? AND action IN ('install.done', 'install.failed') ORDER BY id DESC LIMIT 1").get(id) as
      | { action: string; detail: string }
      | undefined;
    return last?.action === 'install.failed' && (JSON.parse(last.detail) as { wrong_digest_for?: string }).wrong_digest_for === entry?.digest;
  }

  /**
   * Download an entry. Answers at once; the download runs on. The digest is
   * checked when it ends, and weights that are not the pinned ones are
   * deleted again: nobody measured them, so nobody runs them.
   */
  install(id: string, actor: string): { started: boolean } {
    const entry = catalogEntry(id);
    if (!entry) fail(404, `"${id}" is not in the catalogue of local models`);
    if (this.tooBig(entry)) {
      fail(409, `${entry.label} needs ${entry.ram_mb} MB of memory; the engine has ${this.opts.memoryMb} MB — it would never load`);
    }
    if (this.downloading.has(entry.id)) return { started: false };
    this.downloading.set(entry.id, 0);
    this.failures.delete(entry.id);
    this.record(actor, 'install.started', entry.id, { engine_model: entry.engine_model, digest: entry.digest });
    void this.download(entry, actor);
    return { started: true };
  }

  private async download(entry: CatalogEntry, actor: string): Promise<void> {
    let other: string | null = null;
    try {
      await this.opts.engine.pull(entry.engine_model, (f) => this.downloading.set(entry.id, f));
      const found = (await this.opts.engine.installed()).find((m) => m.name === entry.engine_model);
      if (!found || found.digest !== entry.digest) {
        await this.opts.engine.remove(entry.engine_model).catch(() => undefined);
        if (found) other = entry.digest;
        throw new Error(`The download is not the pinned version (got ${found?.digest ?? 'nothing'}, expected ${entry.digest}); it was deleted again`);
      }
      this.record(actor, 'install.done', entry.id, { digest: found.digest });
    } catch (err) {
      const reason = (err as Error).message;
      this.failures.set(entry.id, reason);
      this.record(actor, 'install.failed', entry.id, { reason, ...(other ? { wrong_digest_for: other } : {}) });
      console.error(`[ps-14] installing ${entry.id} failed: ${reason}`);
    } finally {
      this.downloading.delete(entry.id);
    }
  }

  async remove(id: string, actor: string): Promise<void> {
    const entry = catalogEntry(id);
    if (!entry) fail(404, `"${id}" is not in the catalogue of local models`);
    if (this.downloading.has(entry.id)) fail(409, `${entry.label} is downloading — wait until it is done`);
    await this.opts.engine.remove(entry.engine_model);
    this.failures.delete(entry.id);
    this.record(actor, 'removed', entry.id, {});
  }

  /**
   * Free what the next model needs before it loads. The engine keeps a model
   * in memory until its keep-alive ends, and loads the next one beside it
   * whether both fit or not; in the evaluation that is exactly how the kernel
   * came to kill the engine mid-answer. So: when what is loaded and what comes
   * next together exceed the engine's memory, the others go first. A model
   * the catalogue does not know is unloaded too — its size is anybody's guess.
   */
  async makeRoom(entry: CatalogEntry): Promise<void> {
    const others = (await this.opts.engine.loaded()).filter((m) => m.name !== entry.engine_model);
    if (others.length === 0) return;
    const held = others.reduce((sum, m) => sum + (catalogEntry(m.name)?.ram_mb ?? Infinity), 0);
    if (held + entry.ram_mb <= this.opts.memoryMb) return;
    for (const m of others) await this.opts.engine.unload(m.name);
  }

  /** Load the default model so the first person of the day does not wait for it. */
  async warm(): Promise<void> {
    const id = this.opts.defaultModel;
    if (!id) return;
    const entry = await this.usable(id);
    await this.makeRoom(entry);
    await this.opts.engine.load(entry.engine_model, { keepAliveMinutes: this.opts.keepAliveMinutes, contextTokens: entry.context_tokens });
  }
}
