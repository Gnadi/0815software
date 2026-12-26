import type Database from 'better-sqlite3';

/**
 * Subject access and portability (GDPR Art. 15 / 20).
 *
 * The connector gateway knows people by their address: which accounts they
 * connected, which websites their agent stays signed in to, and every action
 * that ran in their name. Never the sign-in itself: a token or a cookie is a
 * credential, and its name and dates are what is held ABOUT the person.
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
  const rows = (sql: string) => db.prepare(sql).all(person);
  const records: Record<string, unknown[]> = {
    connected_accounts: rows('SELECT connector_id, external_account, connected_at FROM gateway_accounts WHERE LOWER(person) = ? ORDER BY connector_id'),
    calls: rows('SELECT id, connector_id, action, run_id, test, ok, error, at FROM gateway_calls WHERE LOWER(person) = ? ORDER BY id'),
    writes: rows('SELECT connector_id, state, at FROM gateway_writes WHERE LOWER(person) = ? ORDER BY at'),
    browser_sessions: rows('SELECT connector_id, run_id, agent, created_at FROM gateway_browser_sessions WHERE LOWER(person) = ? ORDER BY created_at'),
    remembered_sign_ins: rows('SELECT connector_id, agent, host, created_at, expires_at FROM gateway_browser_sign_ins WHERE LOWER(person) = ? ORDER BY id'),
    connectors_requested: rows('SELECT id, name, reason, created_at FROM gateway_connectors WHERE LOWER(requested_by) = ? ORDER BY id'),
    versions_approved: rows('SELECT connector_id, version, approved_at FROM gateway_versions WHERE LOWER(approved_by) = ? ORDER BY id'),
    connector_events: rows('SELECT id, connector_id, type, meta, at FROM gateway_events WHERE LOWER(actor) = ? ORDER BY id'),
  };
  for (const [key, value] of Object.entries(records)) if (value.length === 0) delete records[key];
  return { service: 'ps-05-integration-hub', subject: person, exported_at: at, records };
}
