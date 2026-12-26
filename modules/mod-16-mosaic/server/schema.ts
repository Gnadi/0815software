import type Database from 'better-sqlite3';

/**
 * Bring a database to this build's schema — whole, or not at all.
 *
 * The steps in db.ts look at one column to decide whether an upgrade was done
 * and then do several things. Cut off in between (full disk, killed at the
 * first start), the column was there and the rest never came: a unique index
 * that keeps a payment from being booked twice was missing for good. So
 * everything runs in one transaction.
 *
 * And a build that is older than the database does not start on it. It would
 * write rows without what the newer one relies on, with every healthcheck
 * green. `PRAGMA user_version` carries the number (server/schema-version.ts);
 * 0 is a database from before there was one.
 *
 * Foreign keys are off meanwhile — the pragma does nothing inside a
 * transaction, and with them on, rebuilding a table deletes its children's
 * rows — and what an upgrade leaves without its parent undoes it.
 */
export function bringUp(db: Database.Database, version: number, schema: (db: Database.Database) => void): void {
  const found = db.pragma('user_version', { simple: true }) as number;
  if (found > version) {
    throw new Error(
      `This database was written by a newer version (schema ${found}, this build knows ${version}). ` +
        'Start the newer version again, or restore the backup from before the update.',
    );
  }
  const orphans = (): number => (db.pragma('foreign_key_check') as unknown[]).length;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      if (found === version) return schema(db);
      const before = orphans();
      schema(db);
      if (orphans() > before) throw new Error('The upgrade would leave rows without their parent; the database was not changed.');
      db.pragma(`user_version = ${version}`);
    }).immediate();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}
