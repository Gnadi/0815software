import { readFile } from 'node:fs/promises';
import { ServiceError } from '@0815software/platform-clients';
import type Database from 'better-sqlite3';
import type { MirrorOutcome, PlatformHooks } from './platform.js';
import { copyKeptUntil } from './retention.js';
import { blobPath } from './storage.js';

/**
 * The copies outside the module: every version's bytes in PS-06, every live
 * document's title and text in PS-09.
 *
 * What changed is noted in `mirror_jobs` and leaves it only when the service
 * took it. A job says WHICH version or document to look at, never what to do:
 * when it is run it compares with the rows as they are then, and copies or
 * removes. So a service that was away gets the present state, once, and a
 * document deleted meanwhile is not indexed after all.
 */

type Target = 'files' | 'search';

export interface Mirror {
  /** Note a version of a document for PS-06 (written or destroyed). */
  version(documentId: number, versionNo: number): void;
  /** Note every version of a document for PS-06: it has to be kept longer than PS-06 was told. */
  versions(documentId: number): void;
  /** Note a document for PS-09 (new text, deleted, destroyed). */
  document(documentId: number): void;
  /** Note everything there is — what an administrator's "re-index" does. */
  everything(): void;
  /** Work off what is noted; resolves when this pass is over. Never rejects. */
  sync(): Promise<void>;
  /** How far the copies of a destroyed document are gone. */
  outcome(documentId: number): MirrorOutcome;
}

const RETRY_MS = 5 * 60_000;

export function createMirror(db: Database.Database, storageDir: string, platform: PlatformHooks): Mirror {
  const on: Record<Target, boolean> = { files: platform.filesConfigured, search: platform.searchConfigured };
  const put = db.prepare(
    `INSERT INTO mirror_jobs (target, document_id, version_no) VALUES (?, ?, ?)
     ON CONFLICT (target, document_id, version_no) DO UPDATE SET error = NULL, refused = 0, rev = rev + 1`,
  );
  const note = (target: Target, documentId: number, versionNo: number): void => {
    if (on[target]) put.run(target, documentId, versionNo);
  };

  const run = async (job: { target: Target; document_id: number; version_no: number }): Promise<void> => {
    if (job.target === 'files') {
      const v = db.prepare('SELECT storage_path, content_type FROM document_versions WHERE document_id = ? AND version_no = ?').get(job.document_id, job.version_no) as
        | { storage_path: string; content_type: string }
        | undefined;
      if (v) await platform.putVersion(job.document_id, job.version_no, await readFile(blobPath(storageDir, v.storage_path)), v.content_type, copyKeptUntil(db, job.document_id, Date.now()));
      else await platform.removeVersion(job.document_id, job.version_no);
      return;
    }
    const doc = db
      .prepare(
        `SELECT d.id, d.matter_id, d.title,
                (SELECT t.text FROM document_versions v JOIN version_text t ON t.version_id = v.id WHERE v.document_id = d.id ORDER BY v.version_no DESC LIMIT 1) AS text
           FROM documents d WHERE d.id = ? AND d.deleted_at IS NULL`,
      )
      .get(job.document_id) as { id: number; matter_id: number; title: string; text: string | null } | undefined;
    if (doc) await platform.indexDocument({ docId: doc.id, matterId: doc.matter_id, title: doc.title, text: doc.text ?? '' });
    else await platform.unindexDocument(job.document_id);
  };

  const outcome = (documentId: number): MirrorOutcome => {
    const left = (target: Target) => db.prepare('SELECT 1 FROM mirror_jobs WHERE target = ? AND document_id = ?').get(target, documentId) !== undefined;
    const of = (target: Target) => (!on[target] ? 'not configured' : left(target) ? 'failed' : 'removed');
    return { search: of('search'), files: of('files') };
  };

  const pass = async (): Promise<void> => {
    const away = new Set<Target>();
    const jobs = db.prepare('SELECT * FROM mirror_jobs WHERE refused = 0 ORDER BY id').all() as {
      id: number;
      target: Target;
      document_id: number;
      version_no: number;
      rev: number;
    }[];
    for (const job of jobs) {
      if (away.has(job.target) || !on[job.target]) continue;
      try {
        await run(job);
        // Noted again while it was on its way: once more, next time.
        db.prepare('DELETE FROM mirror_jobs WHERE id = ? AND rev = ?').run(job.id, job.rev);
        db.prepare('UPDATE disposals SET mirrors = ? WHERE document_id = ?').run(JSON.stringify(outcome(job.document_id)), job.document_id);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // What the service refuses for what it is, or a file that is gone here,
        // stays on the list but holds up nothing else.
        const refused = (err instanceof ServiceError && [400, 413, 415, 422].includes(err.status)) || (err as NodeJS.ErrnoException).code === 'ENOENT';
        // PS-06 still has to keep the copy (or holds other bytes under its key):
        // asked again next time — the day passes — and no reason to stop here.
        const held = err instanceof ServiceError && err.status === 409;
        if (!refused && !held) away.add(job.target);
        db.prepare('UPDATE mirror_jobs SET error = ?, refused = ? WHERE id = ? AND rev = ?').run(message, refused ? 1 : 0, job.id, job.rev);
        console.warn(`[mod-09] copying to ${job.target === 'files' ? 'PS-06' : 'PS-09'} ${refused ? 'refused' : 'waits'}: document ${job.document_id}: ${message}`);
      }
    }
  };

  let last: Promise<void> = Promise.resolve();
  return {
    version: (documentId, versionNo) => note('files', documentId, versionNo),
    versions(documentId) {
      for (const no of db.prepare('SELECT version_no FROM document_versions WHERE document_id = ?').pluck().all(documentId) as number[]) note('files', documentId, no);
    },
    document: (documentId) => note('search', documentId, 0),
    everything() {
      db.transaction(() => {
        for (const v of db.prepare('SELECT document_id, version_no FROM document_versions').all() as { document_id: number; version_no: number }[]) note('files', v.document_id, v.version_no);
        for (const { id } of db.prepare('SELECT id FROM documents').all() as { id: number }[]) note('search', id, 0);
      })();
    },
    sync() {
      last = last.then(pass).catch((err: unknown) => console.warn('[mod-09] mirroring failed:', err));
      return last;
    },
    outcome,
  };
}

/** Now — what an earlier run left — and every five minutes. */
export function startMirror(mirror: Mirror): void {
  void mirror.sync();
  setInterval(() => void mirror.sync(), RETRY_MS).unref();
}
