import { createHash } from 'node:crypto';
import express from 'express';
import type Database from 'better-sqlite3';
import type { RunFile } from '../shared/types.js';
import { DomainError, executionRow, nowIso } from './agents.js';
import type { AuthConfig } from './auth.js';
import { actorOf } from './auth.js';
import type { PlatformHooks } from './platform.js';
import { bytesMatch } from './run-files.js';

/**
 * Files a person gives their agent to upload in its browser — "Unterlagen"
 * (docs/AI-AGENTS-BROWSER.md § 6: uploads from 0815, after the person's yes).
 *
 * Two decisions by the person, never one: putting a file here makes it
 * available to that one execution's runs; each upload still waits for their
 * yes in the browser, with the file's name and the website in front of them.
 * The agent sees names and sizes, never the content — it names the file, and
 * the bytes go from here through PS-05 to PS-13 without passing the model.
 *
 * The same short list as downloads: PDF, PNG, JPEG, CSV, text, XML without
 * DTD, DOCX/XLSX/PPTX without macros — the website gets nothing that runs.
 * Five files, 10 MB each. They go with the execution; the person removes
 * them whenever they like.
 */

export const MAX_EXECUTION_FILES = 5;
const MAX_BYTES = 10 * 1024 * 1024;

const KINDS: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  csv: 'text/csv',
  txt: 'text/plain',
  xml: 'application/xml',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function executionFileSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS execution_files (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      execution_id  INTEGER NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
      name          TEXT    NOT NULL,
      type          TEXT    NOT NULL,
      size          INTEGER NOT NULL,
      sha256        TEXT    NOT NULL,
      content       BLOB    NOT NULL,
      added_by      TEXT    NOT NULL,
      created_at    TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS execution_files_execution ON execution_files(execution_id);
  `);
}

/** What the agent is told it may upload: `doc-<id>`, name, kind, size. */
export function executionFiles(db: Database.Database, executionId: number): RunFile[] {
  executionFileSchema(db);
  return db.prepare('SELECT id, name, type, size, sha256, created_at FROM execution_files WHERE execution_id = ? ORDER BY id').all(executionId) as RunFile[];
}

/** One file of this execution, with its bytes — null for any other execution's. */
export function executionFile(db: Database.Database, executionId: number, id: number): { name: string; content: Buffer } | null {
  executionFileSchema(db);
  return (db.prepare('SELECT name, content FROM execution_files WHERE execution_id = ? AND id = ?').get(executionId, id) as { name: string; content: Buffer } | undefined) ?? null;
}

/** The route parses its own, larger body: skip the module's small one for it. */
export const EXECUTION_FILE_UPLOAD = /^\/api\/executions\/\d+\/files$/;

export function mountExecutionFiles(app: express.Express, { db, auth, platform }: { db: Database.Database; auth: AuthConfig; platform: PlatformHooks }): void {
  executionFileSchema(db);
  // Only the execution's person: whoever else asks gets a 404, as for its runs.
  const own = (req: express.Request, res: express.Response) => {
    const id = Number(req.params.id);
    const execution = Number.isInteger(id) && id > 0 ? executionRow(db, id) : null;
    if (!execution || execution.person !== actorOf(res, auth)) throw new DomainError(404, 'Execution not found');
    return execution;
  };

  app.get('/api/executions/:id/files', (req, res) => {
    res.json({ files: executionFiles(db, own(req, res).id) });
  });

  app.post('/api/executions/:id/files', express.json({ limit: '14mb' }), (req, res) => {
    const execution = own(req, res);
    const b = (req.body ?? {}) as { name?: unknown; content?: unknown };
    const name = typeof b.name === 'string' ? b.name.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '_').replace(/^\.+/, '').trim().slice(0, 120) : '';
    const bytes = typeof b.content === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(b.content) ? Buffer.from(b.content, 'base64') : Buffer.alloc(0);
    const ext = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? '';
    const type = KINDS[ext];
    const problem =
      !name ? { field: 'name', message: 'name is required' }
      : bytes.length === 0 ? { field: 'content', message: 'the file is empty or not base64' }
      : bytes.length > MAX_BYTES ? { field: 'content', message: 'at most 10 MB' }
      : !type ? { field: 'name', message: 'only PDF, PNG, JPEG, CSV, TXT, XML, DOCX, XLSX or PPTX' }
      : !bytesMatch(name, type, bytes) ? { field: 'content', message: 'the file is not what its name says, or holds macros or script' }
      : executionFiles(db, execution.id).length >= MAX_EXECUTION_FILES ? { field: 'content', message: `at most ${MAX_EXECUTION_FILES} files per agent` }
      : null;
    if (problem) throw new DomainError(422, 'Validation failed', [problem]);
    const actor = actorOf(res, auth);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const info = db
      .prepare('INSERT INTO execution_files (execution_id, name, type, size, sha256, content, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(execution.id, name, type, bytes.length, sha256, bytes, actor, nowIso());
    void platform.audit({ actor, action: 'execution.file_added', resource: `execution:${execution.id}`, metadata: { file: Number(info.lastInsertRowid), name, size: bytes.length, sha256 } });
    res.status(201).json({ files: executionFiles(db, execution.id) });
  });

  app.delete('/api/executions/:id/files/:fid', (req, res) => {
    const execution = own(req, res);
    const gone = db.prepare('DELETE FROM execution_files WHERE execution_id = ? AND id = ?').run(execution.id, Number(req.params.fid)).changes;
    if (gone === 0) throw new DomainError(404, 'File not found');
    void platform.audit({ actor: actorOf(res, auth), action: 'execution.file_removed', resource: `execution:${execution.id}`, metadata: { file: Number(req.params.fid) } });
    res.json({ files: executionFiles(db, execution.id) });
  });
}
