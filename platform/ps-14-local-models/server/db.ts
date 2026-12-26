import Database from 'better-sqlite3';
import { runMigrations, type Migration } from './migrations.js';
import { callsSchema } from './chat.js';
import { modelEventsSchema } from './models.js';

/**
 * Ordered schema migrations. Never edit a shipped migration; append a new one
 * instead. PS-14 keeps little: the call log (no content) and who installed
 * or removed which model. The weights live in the engine's volume, not here —
 * and not in the backup: they are downloaded again, and checked again.
 */
export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: 'baseline',
    up(db) {
      db.exec(callsSchema);
      db.exec(modelEventsSchema);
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
