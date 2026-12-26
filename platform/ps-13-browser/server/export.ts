import type Database from 'better-sqlite3';

/**
 * Subject access and portability (GDPR Art. 15 / 20): the browser sessions run
 * for a person, what happened in them, and the websites they confirmed for
 * signing in. Never what they typed — it is not stored.
 */

export interface SubjectExport {
  service: string;
  subject: string;
  exported_at: string;
  /** Empty when this service holds nothing about them — itself a real answer. */
  records: Record<string, unknown[]>;
}

export function exportSubject(db: Database.Database, subject: string, at: string): SubjectExport {
  const person = subject.trim().toLowerCase();
  const records: Record<string, unknown[]> = {
    sessions: db.prepare('SELECT id, ref, caller, rule, created_at, closes_at FROM sessions WHERE LOWER(person) = ? ORDER BY id').all(person),
    session_events: db
      .prepare('SELECT id, session_id, type, detail, actor, at FROM session_events WHERE LOWER(actor) = ? OR session_id IN (SELECT id FROM sessions WHERE LOWER(person) = ?) ORDER BY id')
      .all(person, person),
    login_sites: db.prepare('SELECT host, confirmed_at FROM person_login_sites WHERE LOWER(person) = ? ORDER BY host').all(person),
    sites_blocked: db.prepare('SELECT host, blocked_at FROM login_site_blocks WHERE LOWER(blocked_by) = ? ORDER BY host').all(person),
  };
  for (const [key, value] of Object.entries(records)) if (value.length === 0) delete records[key];
  return { service: 'ps-13-browser', subject: person, exported_at: at, records };
}
