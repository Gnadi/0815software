import type Database from 'better-sqlite3';
import { nowIso } from './auth.js';
import { DomainError } from './errors.js';

/**
 * What was said to a model does not stay for ever. The call log answers "who
 * asked which model, when, at what cost" for as long as the database lives;
 * the text of the question and the answer — tickets, staff records, mail — is
 * blanked after COMPLETIONS_RETENTION_DAYS, or sooner when the caller keeps it
 * itself (`keep_content: false`).
 */

/** What stands in `completions.request` once its text is gone. */
export const NOT_KEPT = 'not kept';

/**
 * A caller that keeps its own record still needs its idempotency key to work:
 * a request repeated after a dropped connection must get the same answer and
 * not be paid for twice. So its text stays this long, and no longer.
 */
export const REPLAY_WINDOW_MS = 3_600_000;

/** Until when the text of a call stays whatever the retention says; null: the retention decides. */
export function contentUntil(keepContent: boolean, now: number): string | null {
  return keepContent ? null : nowIso(now + REPLAY_WINDOW_MS);
}

/** The answer to a repeated key is gone: say so — an empty answer would pass for the model's. */
export function assertStillKept(row: { content_erased_at: string | null }): void {
  if (row.content_erased_at !== null) throw new DomainError(409, 'The answer to this idempotency_key is no longer kept — ask again with a new key');
}

const BLANK = `UPDATE completions SET request = json_object('content', '${NOT_KEPT}'), response = '', tool_calls = NULL, content_erased_at = ?`;

/** Blank one call's text now; tokens, cost and who asked stay. False: no such call. */
export function eraseCompletion(db: Database.Database, id: number, now = Date.now()): boolean {
  if (!db.prepare('SELECT 1 FROM completions WHERE id = ?').get(id)) return false;
  db.prepare(`${BLANK} WHERE id = ? AND content_erased_at IS NULL`).run(nowIso(now), id);
  return true;
}

export interface Purged {
  completions: number;
  agent_runs: number;
  embeddings: number;
}

/**
 * Blank what is older than `days`. The embedding cache holds its input in the
 * clear and only saves computing it again, so its old rows go whole. RAG
 * documents are a caller's collection, not a log: they stay until it deletes
 * them (DELETE /api/rag/…).
 */
export function purgeOldContent(db: Database.Database, days: number, now = Date.now()): Purged {
  const cutoff = nowIso(now - days * 86_400_000);
  const at = nowIso(now);
  return db.transaction(() => ({
    completions: db
      .prepare(`${BLANK} WHERE content_erased_at IS NULL AND (created_at < ? OR (content_until IS NOT NULL AND content_until < ?))`)
      .run(at, cutoff, at).changes,
    agent_runs: db.prepare("UPDATE agent_runs SET goal = '', transcript = '[]', output = '' WHERE created_at < ? AND transcript <> '[]'").run(cutoff).changes,
    embeddings: db.prepare('DELETE FROM embeddings WHERE created_at < ?').run(cutoff).changes,
  }))();
}
