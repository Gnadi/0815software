import type Database from 'better-sqlite3';

/**
 * The sign-in log names a person, an address and an IP per attempt. It is kept
 * to look into a break-in, which nobody does after half a year; without an end
 * it would be a movement profile of everybody who ever worked here. Outcomes
 * that say who was given or lost access (roles, erasure) stay in PS-07.
 */
export function pruneAuthEvents(db: Database.Database, retentionDays: number, now = Date.now()): number {
  const cutoff = new Date(now - retentionDays * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return db.prepare('DELETE FROM auth_events WHERE created_at < ?').run(cutoff).changes;
}
