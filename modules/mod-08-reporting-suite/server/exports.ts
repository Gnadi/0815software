import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RunContext } from './runs.js';

/**
 * The files runs leave behind. A report may hold personal data, and its files
 * lie in a volume no screen lists: they go with their report, and after
 * EXPORT_RETENTION_DAYS — an hourly schedule writes 8,760 of them a year.
 */

export const DEFAULT_EXPORT_RETENTION_DAYS = 90;

/** Exactly what `executeRun` writes; anything else in the directory is not ours to touch. */
const EXPORT_FILE = /^report-(\d+)-.*\.(csv|xlsx)$/;

function files(exportsDir: string): { path: string; reportId: number }[] {
  if (!existsSync(exportsDir)) return [];
  return readdirSync(exportsDir).flatMap((name) => {
    const m = EXPORT_FILE.exec(name);
    return m ? [{ path: join(exportsDir, name), reportId: Number(m[1]) }] : [];
  });
}

/** With the report: every file it ever wrote. */
export function removeExportsOf(exportsDir: string, reportId: number): void {
  for (const f of files(exportsDir)) if (f.reportId === reportId) unlinkSync(f.path);
}

/** Files past their time, and those of reports deleted before this existed. Returns how many went. */
export function pruneExports(ctx: Pick<RunContext, 'db' | 'exportsDir' | 'exportRetentionDays' | 'now'>): number {
  const oldest = (ctx.now ?? Date.now)() - (ctx.exportRetentionDays ?? DEFAULT_EXPORT_RETENTION_DAYS) * 86_400_000;
  const report = ctx.db.prepare('SELECT 1 FROM reports WHERE id = ?');
  let removed = 0;
  for (const f of files(ctx.exportsDir)) {
    if (statSync(f.path).mtimeMs >= oldest && report.get(f.reportId)) continue;
    unlinkSync(f.path);
    removed += 1;
  }
  return removed;
}

/** The history keeps its row unchanged; the path is only shown while there is a file at it. */
export const filePathOf = (path: string | null): string | null => (path !== null && existsSync(resolve(path)) ? path : null);
