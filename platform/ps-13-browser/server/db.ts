import Database from 'better-sqlite3';
import { runMigrations, type Migration } from './migrations.js';
import { loginBlockSchema, sessionSchema } from './sessions.js';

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
      sessionSchema(db);
    },
  },
  {
    id: 2,
    name: 'login-site-blocks',
    // Sign-in websites the admin blocked after a person confirmed them.
    up(db) {
      db.exec(loginBlockSchema);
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
