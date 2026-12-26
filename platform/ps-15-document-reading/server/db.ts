import Database from 'better-sqlite3';
import { runMigrations, type Migration } from './migrations.js';

/**
 * Ordered schema migrations. Never edit a shipped migration; append a new one
 * instead. PS-15 keeps one thing: that a document was read and how — its
 * hash, the route taken, which fields came out — never what it said. The
 * supplier, the amounts and the bank account belong to the module that owns
 * the bill (docs/PII-MAP.md).
 */
export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: 'baseline',
    up(db) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS readings (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        document_sha256 TEXT    NOT NULL,
        source          TEXT    NOT NULL,   -- e-invoice | text | model
        syntax          TEXT,               -- cii | ubl | ebinterface
        embedded        INTEGER NOT NULL DEFAULT 0,
        provider        TEXT    NOT NULL,   -- none, or who read it as PS-04 said
        model           TEXT,
        fields_found    TEXT    NOT NULL,   -- comma-separated field names
        warning_count   INTEGER NOT NULL,
        created_at      TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_readings_at ON readings(created_at, id);
    `);
    },
  },
];

export function openDb(path: string): Database.Database {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  // Every commit reaches the disk before it is confirmed; WAL's default does not promise that.
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  // What is erased is overwritten, not only unlinked — in the file and in every backup of it.
  db.pragma('secure_delete = ON');
  runMigrations(db, MIGRATIONS);
  return db;
}

/** Forget readings older than the retention, so the record does not grow forever. */
export function pruneReadings(db: Database.Database, retentionDays: number, now: number): number {
  const cutoff = new Date(now - retentionDays * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return db.prepare('DELETE FROM readings WHERE created_at < ?').run(cutoff).changes;
}
