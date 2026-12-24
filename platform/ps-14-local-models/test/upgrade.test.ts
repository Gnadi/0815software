import { describe, expect, it } from 'vitest';
import { MIGRATIONS, openDb } from '../server/db.js';
import { pendingCount, runMigrations } from '../server/migrations.js';

/**
 * Upgrading a customer runs this service's migrations over a database that
 * already holds their call log. An empty database proves nothing about that,
 * so this fills every table, forgets which migrations ran, and replays them.
 */
function census(db: import('better-sqlite3').Database): Record<string, number> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations'")
    .all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) => [name, (db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]));
}

describe('upgrading an existing installation', () => {
  it('replays every migration over real rows without losing any of them', () => {
    const db = openDb(':memory:');
    db.prepare(
      `INSERT INTO calls (at, caller, on_behalf_of, model, priority, queue_ms, duration_ms, prompt_tokens, completion_tokens, eval_ms, outcome)
       VALUES ('2026-12-01T10:00:00Z', 'ps-04-ai-platform', 'mod-12-support-tickets', 'gemma4-e4b', 'interactive', 5, 9000, 800, 120, 8000, 'ok')`,
    ).run();
    db.prepare("INSERT INTO model_events (at, actor, action, model, detail) VALUES ('2026-12-01T09:00:00Z', 'admin', 'install.done', 'gemma4-e4b', '{}')").run();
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
});
