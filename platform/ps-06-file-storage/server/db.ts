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
      CREATE TABLE IF NOT EXISTS buckets (
        name       TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS objects (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        bucket       TEXT    NOT NULL REFERENCES buckets(name) ON DELETE CASCADE,
        key          TEXT    NOT NULL,
        content_type TEXT    NOT NULL DEFAULT 'application/octet-stream',
        size         INTEGER NOT NULL,
        sha256       TEXT    NOT NULL,
        metadata     TEXT    NOT NULL DEFAULT '{}',
        content      BLOB    NOT NULL,
        created_at   TEXT    NOT NULL,
        updated_at   TEXT    NOT NULL,
        UNIQUE (bucket, key)
      );

      CREATE INDEX IF NOT EXISTS idx_objects_bucket ON objects(bucket, key);
    `);
    },
  },
  {
    // Write-once until a day: server/storage.ts refuses with a sentence, these
    // triggers refuse whatever else touches the row — a repair script, a later
    // migration, a bucket deleted with everything in it. They read the clock
    // themselves, as `heldSince` does: the day has to be over everywhere (UTC-12).
    id: 2,
    name: 'retention',
    up(db) {
      const columns = (db.prepare("SELECT name FROM pragma_table_info('objects')").all() as { name: string }[]).map((c) => c.name);
      if (!columns.includes('retain_until')) {
        db.exec(`ALTER TABLE objects ADD COLUMN retain_until TEXT
          CHECK (retain_until IS NULL OR retain_until GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')`);
      }
      const today = "date('now', '-12 hours')";
      const fixed = ['id', 'bucket', 'key', 'content_type', 'size', 'sha256', 'metadata', 'content', 'created_at'];
      db.exec(`
      CREATE INDEX IF NOT EXISTS idx_objects_retained ON objects(retain_until) WHERE retain_until IS NOT NULL;

      CREATE TRIGGER IF NOT EXISTS objects_retained_no_delete BEFORE DELETE ON objects
      WHEN OLD.retain_until >= ${today}
      BEGIN SELECT RAISE(ABORT, 'the object is under retention'); END;

      CREATE TRIGGER IF NOT EXISTS objects_retained_no_update BEFORE UPDATE ON objects
      WHEN OLD.retain_until >= ${today}
       AND (NEW.retain_until IS NULL OR NEW.retain_until < OLD.retain_until
            OR ${fixed.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ')})
      BEGIN SELECT RAISE(ABORT, 'the object is under retention'); END;

      -- INSERT OR REPLACE removes the old row without firing the trigger on DELETE.
      CREATE TRIGGER IF NOT EXISTS objects_retained_no_replace BEFORE INSERT ON objects
      WHEN EXISTS (SELECT 1 FROM objects WHERE ((bucket = NEW.bucket AND key = NEW.key) OR id = NEW.id) AND retain_until >= ${today})
      BEGIN SELECT RAISE(ABORT, 'the object is under retention'); END;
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
