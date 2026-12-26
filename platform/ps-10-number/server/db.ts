import Database from 'better-sqlite3';
import { runMigrations, type Migration } from './migrations.js';

/**
 * Ordered schema migrations. 001 is the v1 baseline — idempotent
 * `CREATE TABLE IF NOT EXISTS`, so databases created before the runner adopt
 * it cleanly. Never edit a shipped migration; append a new one instead.
 */
export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: 'baseline',
    up(db) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS sequences (
        scope      TEXT PRIMARY KEY,
        format     TEXT NOT NULL,
        period     TEXT NOT NULL DEFAULT 'none'
                   CHECK (period IN ('none','year','month','day')),
        created_at TEXT NOT NULL
      );

      -- One gapless counter per (scope, period_key). A new period key restarts
      -- the count at 1; within a period the sequence is gapless.
      CREATE TABLE IF NOT EXISTS counters (
        scope      TEXT NOT NULL,
        period_key TEXT NOT NULL,
        last_seq   INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (scope, period_key)
      );
    `);
    },
  },
  {
    id: 2,
    name: 'allocations',
    up(db) {
      db.exec(`
      -- Every number given out: to whom, when, for which document. Append-only.
      -- doc_key is what the caller calls that document; asking again for it
      -- (the first answer was lost) returns this row instead of a new number.
      CREATE TABLE IF NOT EXISTS allocations (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        scope         TEXT NOT NULL,
        period_key    TEXT NOT NULL,
        value         INTEGER NOT NULL,
        formatted     TEXT NOT NULL,
        doc_key       TEXT,
        -- Set when the caller had numbered further than this counter knew:
        -- the numbers from here up to value - 1 were its own.
        skipped_from  INTEGER,
        caller        TEXT NOT NULL,
        allocated_at  TEXT NOT NULL,
        UNIQUE (scope, period_key, value)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_allocations_key ON allocations (scope, caller, doc_key) WHERE doc_key IS NOT NULL;
      CREATE TRIGGER IF NOT EXISTS allocations_no_update BEFORE UPDATE ON allocations
        BEGIN SELECT RAISE(ABORT, 'allocations are append-only'); END;
      CREATE TRIGGER IF NOT EXISTS allocations_no_delete BEFORE DELETE ON allocations
        BEGIN SELECT RAISE(ABORT, 'allocations are append-only'); END;
    `);
    },
  },
];

/** Open (or create) the database, apply pragmas, and run pending migrations. */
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
