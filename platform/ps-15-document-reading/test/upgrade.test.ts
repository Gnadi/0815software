import { describe, expect, it } from 'vitest';
import { MIGRATIONS, openDb, pruneReadings } from '../server/db.js';
import { pendingCount, runMigrations } from '../server/migrations.js';

/**
 * Upgrading a customer runs this service's migrations over a database that
 * already holds their record of readings. An empty database proves nothing
 * about that, so this fills every table, forgets which migrations ran, and
 * replays them.
 */
function census(db: import('better-sqlite3').Database): Record<string, number> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations'")
    .all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) => [name, (db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]));
}

const row = (at: string) =>
  `INSERT INTO readings (document_sha256, source, syntax, embedded, provider, model, fields_found, warning_count, created_at)
   VALUES ('${'a'.repeat(64)}', 'e-invoice', 'cii', 1, 'none', NULL, 'invoice_number,gross_cents', 0, '${at}')`;

describe('upgrading an existing installation', () => {
  it('replays every migration over real rows without losing any of them', () => {
    const db = openDb(':memory:');
    db.prepare(row('2026-12-01T10:00:00Z')).run();
    const before = census(db);
    expect(Object.values(before).every((n) => n > 0)).toBe(true);
    db.prepare('DELETE FROM schema_migrations').run();
    expect(pendingCount(db, MIGRATIONS)).toBe(MIGRATIONS.length);
    runMigrations(db, MIGRATIONS);
    expect(pendingCount(db, MIGRATIONS)).toBe(0);
    expect(census(db)).toEqual(before);
  });

  it('refuses a database that a newer build has upgraded', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (999, 'from the future', 'x')").run();
    expect(() => runMigrations(db, MIGRATIONS)).toThrow(/newer version/);
    db.close();
  });

  it('is a no-op when everything is already applied', () => {
    const db = openDb(':memory:');
    expect(runMigrations(db, MIGRATIONS)).toBe(0);
  });

  it('forgets readings past the retention, and only those', () => {
    const db = openDb(':memory:');
    db.prepare(row('2025-01-01T00:00:00Z')).run();
    db.prepare(row('2026-12-01T00:00:00Z')).run();
    expect(pruneReadings(db, 365, Date.parse('2026-12-10T00:00:00Z'))).toBe(1);
    expect(census(db).readings).toBe(1);
  });
});
