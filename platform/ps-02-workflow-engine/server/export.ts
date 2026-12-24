import type Database from 'better-sqlite3';

/**
 * Subject access and portability (GDPR Art. 15 / 20).
 *
 * This service stores what callers hand it: event payloads on their way to a
 * webhook, and the input of a workflow. Neither has a column for a person, so
 * the subject is searched for in the text — an address in a payload is found,
 * a person named only by a module's record number is not.
 */

export interface SubjectExport {
  service: string;
  subject: string;
  exported_at: string;
  /** Empty when this service holds nothing about them — itself a real answer. */
  records: Record<string, unknown[]>;
}

export function exportSubject(db: Database.Database, subject: string, at: string): SubjectExport {
  const needle = subject.trim().toLowerCase();
  // Escaped: a bare "%" would otherwise hand back everything.
  const like = `%${needle.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const records: Record<string, unknown[]> = {
    instances: db.prepare("SELECT id, workflow_key, input, created_at FROM workflow_instances WHERE LOWER(input) LIKE ? ESCAPE '\\' ORDER BY id").all(like),
    instance_events: db.prepare("SELECT id, instance_id, type, payload, created_at FROM workflow_events WHERE LOWER(payload) LIKE ? ESCAPE '\\' ORDER BY id").all(like),
    deliveries: db.prepare("SELECT id, event_type, payload, status, created_at FROM webhook_deliveries WHERE LOWER(payload) LIKE ? ESCAPE '\\' ORDER BY id").all(like),
  };
  for (const [key, value] of Object.entries(records)) if (value.length === 0) delete records[key];
  return { service: 'ps-02-workflow-engine', subject: needle, exported_at: at, records };
}
