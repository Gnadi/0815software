import type Database from 'better-sqlite3';

/**
 * Somebody with the database file, not the service: the append-only triggers
 * (server/append-only.ts) are a line for them to drop, and the hash chain is
 * what still tells on them.
 */
export function withTheFile(db: Database.Database): Database.Database {
  for (const name of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").pluck().all() as string[]) db.exec(`DROP TRIGGER ${name}`);
  return db;
}
