import type Database from 'better-sqlite3';
import type { PlatformHooks } from './platform.js';

/**
 * Deletes from PS-06 what an erasure took out of this module.
 *
 * PS-06 cannot take part in the erasure's transaction, so the transaction
 * writes down which copies have to go (`files_to_delete`) and they are deleted
 * after it — at once, and again every few minutes until PS-06 has done it. A
 * file name can name a person, so a row goes the moment its copy is gone.
 */
export interface CopyRemover {
  /** Try every copy still to be deleted; resolves to how many are left. */
  run(): Promise<number>;
  pending(): number;
  /** Try now and then regularly; returns the function that stops it. */
  start(everyMs?: number): () => void;
}

export function createCopyRemover(db: Database.Database, platform: PlatformHooks): CopyRemover {
  const pending = (): number => (db.prepare('SELECT COUNT(*) AS n FROM files_to_delete').get() as { n: number }).n;
  let running: Promise<void> | null = null;

  const pass = async (): Promise<void> => {
    if (!platform.attachmentRemoved) return;
    for (let last = 0; ; ) {
      const row = db.prepare('SELECT id, object_key FROM files_to_delete WHERE id > ? ORDER BY id LIMIT 1').get(last) as { id: number; object_key: string } | undefined;
      if (!row) return;
      last = row.id;
      try {
        await platform.attachmentRemoved(row.object_key);
        db.prepare('DELETE FROM files_to_delete WHERE id = ?').run(row.id);
      } catch (err) {
        console.warn(`[mod-12] a copy in PS-06 could not be deleted, trying again later: ${err instanceof Error ? err.message : String(err)}`);
        // Away for one is away for all — unless it answered, then only this one is stuck.
        if (typeof (err as { status?: unknown }).status !== 'number') return;
      }
    }
  };

  const run = async (): Promise<number> => {
    // One pass at a time; ours starts after it, or it could miss what was just written down.
    while (running) await running;
    running = pass().finally(() => {
      running = null;
    });
    await running;
    return pending();
  };

  return {
    run,
    pending,
    start(everyMs = 5 * 60_000) {
      const go = () => void run().catch((err) => console.warn('[mod-12] deleting copies in PS-06 failed:', err));
      go();
      const timer = setInterval(go, everyMs);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}
