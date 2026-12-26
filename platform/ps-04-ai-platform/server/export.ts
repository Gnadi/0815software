import type Database from 'better-sqlite3';

/**
 * Subject access and portability (GDPR Art. 15 / 20).
 *
 * The call log keeps questions and answers for COMPLETIONS_RETENTION_DAYS, and
 * the knowledge collections and embeddings keep text for as long as their
 * module wants. None of it has a column for a person, so the subject is
 * searched for in the text. The admin's own trace — who approved which model —
 * is found by name.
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
    completions: db
      .prepare("SELECT id, provider, model, caller, request, response, created_at FROM completions WHERE LOWER(request) LIKE ? ESCAPE '\\' OR LOWER(response) LIKE ? ESCAPE '\\' ORDER BY id")
      .all(like, like),
    rag_documents: db.prepare("SELECT id, collection, text, created_at FROM rag_documents WHERE LOWER(text) LIKE ? ESCAPE '\\' ORDER BY id").all(like),
    embedded_texts: db.prepare("SELECT id, model, input, created_at FROM embeddings WHERE LOWER(input) LIKE ? ESCAPE '\\' ORDER BY id").all(like),
    model_changes: db.prepare('SELECT * FROM model_changes WHERE LOWER(actor) = ? ORDER BY id').all(needle),
  };
  for (const [key, value] of Object.entries(records)) if (value.length === 0) delete records[key];
  return { service: 'ps-04-ai-platform', subject: needle, exported_at: at, records };
}
