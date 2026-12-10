import { createHash } from 'node:crypto';
import type express from 'express';
import type Database from 'better-sqlite3';
import type { BrowserFile } from '@0815software/platform-clients';
import type { RunFile } from '../shared/types.js';

/**
 * Files a run's browser downloaded, attached to its report
 * (docs/AI-AGENTS-BROWSER.md § 6: "Downloads … als Anhang an den Bericht").
 *
 * PS-13 lets a download out only after the person's yes and only as a kind
 * of file a viewer opens without running anything; it is checked here once
 * more against the same list, by its bytes — a file that claims to be a PDF
 * and is not never reaches anyone's browser from this module. They are
 * served only as downloads (never shown inline), with no type sniffing and
 * a sandbox policy, so even a file that slipped through cannot run script
 * on this module's origin.
 *
 * Who may fetch one: the run's person, and whoever may see its report. They
 * go with the report — deleted with it, kept with it, purged with the run's
 * retention when nobody kept it.
 */

const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** 5 downloads and 30 screenshots (PS-13's own limits), checked again here. */
const MAX_FILES = 35;

const OFFICE: Record<string, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** Shown inline by a browser if allowed to — so never; everything else is plain bytes to save. */
const SAVE_AS: Record<string, string> = { 'application/pdf': 'application/pdf', 'image/png': 'image/png', 'image/jpeg': 'image/jpeg' };

/** Whether the bytes are what the type says, on the same list PS-13 keeps (server/files.ts there). */
export function bytesMatch(name: string, type: string, bytes: Buffer): boolean {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  const head = bytes.subarray(0, 8);
  switch (type) {
    case 'application/pdf':
      return head.subarray(0, 5).toString('latin1') === '%PDF-';
    case 'image/png':
      return head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg':
      return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'text/csv':
    case 'text/plain':
    case 'application/xml': {
      if (bytes.includes(0)) return false;
      const text = bytes.toString('utf8');
      if (text.includes('�') || /<\s*(script|html|svg|iframe|object)\b/i.test(text)) return false;
      if (type === 'application/xml') return !/<!DOCTYPE|<!ENTITY/i.test(text);
      return !text.replace(/^﻿/, '').trimStart().startsWith('<');
    }
    default: {
      if (OFFICE[ext] !== type) return false;
      const listing = bytes.toString('latin1');
      return head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) && listing.includes('[Content_Types].xml') && !/vbaProject\.bin|activeX/i.test(listing);
    }
  }
}

export function runFileSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS run_files (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id      INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      name        TEXT    NOT NULL,
      type        TEXT    NOT NULL,
      size        INTEGER NOT NULL,
      sha256      TEXT    NOT NULL,
      content     BLOB    NOT NULL,
      created_at  TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS run_files_run ON run_files(run_id);
  `);
}

/** Keeps what checks out; returns what did not, with why — the run's steps say so. */
export function keepRunFiles(db: Database.Database, runId: number, files: readonly BrowserFile[], at: string): { kept: number; refused: { name: string; reason: string }[] } {
  runFileSchema(db);
  const refused: { name: string; reason: string }[] = [];
  let kept = (db.prepare('SELECT COUNT(*) AS n FROM run_files WHERE run_id = ?').get(runId) as { n: number }).n;
  const insert = db.prepare('INSERT INTO run_files (run_id, name, type, size, sha256, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const f of files) {
    const name = String(f.name).replace(/[\\/\u0000-\u001f\u007f"<>|:*?]/g, '_').slice(0, 120) || 'download';
    const bytes = Buffer.from(String(f.content), 'base64');
    const sha = createHash('sha256').update(bytes).digest('hex');
    const why =
      kept >= MAX_FILES ? `more than ${MAX_FILES} files in one run`
      : bytes.length === 0 || bytes.length > MAX_FILE_BYTES ? 'empty or too large'
      : bytes.length !== f.size || sha !== f.sha256 ? 'it did not arrive whole'
      : !bytesMatch(name, f.type, bytes) ? 'it is not what it says it is'
      : null;
    if (why) {
      refused.push({ name, reason: why });
      continue;
    }
    insert.run(runId, name, f.type, bytes.length, sha, bytes, at);
    kept += 1;
  }
  return { kept, refused };
}

export function listRunFiles(db: Database.Database, runId: number): RunFile[] {
  runFileSchema(db);
  return db.prepare('SELECT id, name, type, size, sha256, created_at FROM run_files WHERE run_id = ? ORDER BY id').all(runId) as RunFile[];
}

/** One file of the run, or null — the caller decided already that the person may see the run or its report. */
export function runFile(db: Database.Database, runId: number, fileId: number): (RunFile & { content: Buffer }) | null {
  runFileSchema(db);
  return (db.prepare('SELECT id, name, type, size, sha256, created_at, content FROM run_files WHERE run_id = ? AND id = ?').get(runId, fileId) as (RunFile & { content: Buffer }) | undefined) ?? null;
}

/** As a download, never shown on this module's origin. */
export function sendRunFile(res: express.Response, file: RunFile & { content: Buffer }): void {
  const ascii = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/[\\"]/g, '_');
  res.setHeader('Content-Type', SAVE_AS[file.type] ?? 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Length', String(file.content.length));
  res.end(file.content);
}

/** The report's files go with it. */
export function dropRunFiles(db: Database.Database, runId: number): void {
  runFileSchema(db);
  db.prepare('DELETE FROM run_files WHERE run_id = ?').run(runId);
}

/** Retention: older than the cut-off and on no kept report. */
export function purgeOldRunFiles(db: Database.Database, cutoff: string): number {
  runFileSchema(db);
  return db.prepare('DELETE FROM run_files WHERE created_at < ? AND run_id NOT IN (SELECT run_id FROM reports WHERE kept = 1)').run(cutoff).changes;
}
