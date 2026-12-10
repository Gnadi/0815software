import type Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';

/**
 * One finished example session, for `npm run seed` and the upgrade suite —
 * never run at start-up: a browser service in production starts empty, and an
 * invented session in someone's history would be a lie.
 */
export function seed(db: Database.Database): void {
  if ((db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n > 0) return;
  const at = '2026-12-01T08:00:00.000Z';
  const rule = JSON.stringify({ rule: 'public', allowed_sites: [], blocked_sites: [], login_sites: [], self_confirm_logins: false });
  const id = Number(
    db
      .prepare('INSERT INTO sessions (ref, caller, person, rule, company_data, created_at, closes_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
      .run('demo:1', 'mod-18-ai-agents', 'ada@example.test', rule, at, '2026-12-01T09:00:00.000Z').lastInsertRowid,
  );
  const event = db.prepare('INSERT INTO session_events (session_id, type, detail, actor, at) VALUES (?, ?, ?, ?, ?)');
  event.run(id, 'opened', null, 'ada@example.test', at);
  event.run(id, 'visited', JSON.stringify({ url: 'https://example.org/' }), 'ada@example.test', at);
  event.run(id, 'closed', JSON.stringify({ reason: 'finished' }), 'ada@example.test', '2026-12-01T08:05:00.000Z');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { configFromEnv } = await import('./config.js');
  const { openDb } = await import('./db.js');
  seed(openDb(configFromEnv().databasePath));
}
