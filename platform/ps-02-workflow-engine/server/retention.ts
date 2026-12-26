import type Database from 'better-sqlite3';

/**
 * RETENTION_DAYS: what has ended goes after its time — instances with their
 * input and events, deliveries with their payload, and the keys of ingested
 * events. All of it is the callers' data, people in it included, and it was
 * kept for ever. What is still running or waiting to be sent is never touched.
 * 0 keeps everything.
 */
export function pruneEnded(db: Database.Database, retentionDays: number, now = Date.now()): number {
  if (retentionDays <= 0) return 0;
  const cutoff = new Date(now - retentionDays * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return db.transaction(
    () =>
      db
        .prepare(
          `DELETE FROM workflow_instances WHERE id IN (
             SELECT instance_id FROM workflow_events WHERE type IN ('completed', 'failed') AND created_at < ?)`,
        )
        .run(cutoff).changes +
      db.prepare("DELETE FROM webhook_deliveries WHERE status IN ('delivered', 'dead') AND updated_at < ?").run(cutoff).changes +
      db.prepare('DELETE FROM event_ingests WHERE created_at < ?').run(cutoff).changes,
  )();
}
