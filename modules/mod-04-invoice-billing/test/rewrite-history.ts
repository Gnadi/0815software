import type Database from 'better-sqlite3';

/**
 * Set up a past the module itself could not have written: takes the
 * append-only triggers (server/append-only.ts) away for `edit`, and puts them back.
 */
export function rewriteHistory(db: Database.Database, edit: () => void): void {
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as { name: string; sql: string }[];
  for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
  edit();
  for (const { sql } of triggers) db.exec(sql);
}
