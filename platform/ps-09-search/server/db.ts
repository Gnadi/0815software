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
      CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(
        collection UNINDEXED,
        doc_id     UNINDEXED,
        tenant     UNINDEXED,
        title,
        body,
        tokenize = 'porter unicode61'
      );

      CREATE TABLE IF NOT EXISTS facets (
        rowid_ref INTEGER NOT NULL,          -- search.rowid of the owning document
        key       TEXT    NOT NULL,
        value     TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_facets_ref ON facets(rowid_ref);
      CREATE INDEX IF NOT EXISTS idx_facets_kv  ON facets(key, value);
    `);
    },
  },
  {
    id: 2,
    name: 'which-row-holds-a-document',
    up(db) {
      // An FTS5 table has no index on its UNINDEXED columns: finding the old
      // version of a document read every document, and rebuilding an index of
      // 25,000 took minutes in which nobody else was answered.
      db.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        rowid_ref  INTEGER PRIMARY KEY,      -- search.rowid
        collection TEXT NOT NULL,
        doc_id     TEXT NOT NULL,
        tenant     TEXT NOT NULL,
        UNIQUE (collection, doc_id, tenant)
      );
      INSERT OR REPLACE INTO documents SELECT rowid, collection, doc_id, tenant FROM search ORDER BY rowid;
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
