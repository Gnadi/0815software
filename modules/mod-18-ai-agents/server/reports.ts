import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import type { FieldError, Report, ReportVisibility } from '../shared/types.js';
import { agentRow, DomainError, nowIso } from './agents.js';
import { mayDeleteReport, maySeeReport } from './ownership.js';
import { dropRunFiles } from './run-files.js';

/**
 * The archive of what agents produced. A report never changes (a trigger
 * refuses it); a new run makes a new one. Who sees it is its owner's choice,
 * because it holds what the owner was allowed to see in the run.
 */

interface ReportRow {
  id: number;
  run_id: number;
  agent_id: number;
  owner: string;
  title: string;
  content: string;
  visibility: ReportVisibility;
  shared_with: string;
  kept: number;
  created_at: string;
}

function toReport(db: Database.Database, row: ReportRow): Report {
  return {
    id: row.id,
    run_id: row.run_id,
    agent_id: row.agent_id,
    agent_title: agentRow(db, row.agent_id).title,
    owner: row.owner,
    title: row.title,
    content: row.content,
    visibility: row.visibility,
    shared_with: JSON.parse(row.shared_with) as string[],
    kept: row.kept === 1,
    created_at: row.created_at,
  };
}

function event(db: Database.Database, reportId: number, type: string, actor: string, detail: unknown = null): void {
  db.prepare('INSERT INTO report_events (report_id, type, detail, actor, at) VALUES (?, ?, ?, ?, ?)').run(reportId, type, detail === null ? null : JSON.stringify(detail), actor, nowIso());
}

export function createReport(db: Database.Database, r: { runId: number; agentId: number; owner: string; title: string; content: string }): number {
  const info = db
    .prepare('INSERT INTO reports (run_id, agent_id, owner, title, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(r.runId, r.agentId, r.owner, r.title.slice(0, 200), r.content.slice(0, 200_000), nowIso());
  const id = Number(info.lastInsertRowid);
  event(db, id, 'created', r.owner, { run: r.runId });
  return id;
}

function reportRow(db: Database.Database, id: number): ReportRow {
  const row = db.prepare('SELECT * FROM reports WHERE id = ?').get(id) as ReportRow | undefined;
  if (!row) throw new DomainError(404, 'Report not found');
  return row;
}

export function getReport(db: Database.Database, id: number, actor: string): Report {
  const report = toReport(db, reportRow(db, id));
  if (!maySeeReport(report, actor)) throw new DomainError(404, 'Report not found');
  return report;
}

/** Visible reports, newest first; `query` searches title and content, `agent` narrows to one agent's series. */
export function listReports(
  db: Database.Database,
  actor: string,
  filter: { agentId?: number; query?: string; mineOnly?: boolean; limit: number; offset: number },
): { reports: Omit<Report, 'content'>[]; total: number } {
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.agentId !== undefined) (where.push('agent_id = ?'), args.push(filter.agentId));
  if (filter.query) {
    where.push("(title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')");
    const like = `%${filter.query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    args.push(like, like);
  }
  const rows = db.prepare(`SELECT * FROM reports ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC`).all(...args) as ReportRow[];
  const visible = rows.map((r) => toReport(db, r)).filter((r) => maySeeReport(r, actor) && (!filter.mineOnly || r.owner === actor));
  return {
    reports: visible.slice(filter.offset, filter.offset + filter.limit).map(({ content: _content, ...rest }) => rest),
    total: visible.length,
  };
}

/**
 * The report before this one in the same agent's series for the same owner —
 * for "what changed". Only if `actor` may read that one as well: its lines are
 * what "removed" shows, and sharing one report is not sharing the last.
 */
export function previousInSeries(db: Database.Database, report: Report, actor: string): Report | null {
  const row = db
    .prepare('SELECT * FROM reports WHERE agent_id = ? AND owner = ? AND id < ? ORDER BY id DESC LIMIT 1')
    .get(report.agent_id, report.owner, report.id) as ReportRow | undefined;
  const previous = row ? toReport(db, row) : null;
  return previous && maySeeReport(previous, actor) ? previous : null;
}

/**
 * Lines added and removed against the previous report of the series —
 * derived on request, never stored. Line-level, by a longest common
 * subsequence; good enough to see that "3 open tickets" became "5".
 */
export function changesSince(previous: string, current: string): { added: string[]; removed: string[] } {
  const a = previous.split('\n');
  const b = current.split('\n');
  if (a.length * b.length > 4_000_000) return { added: b, removed: a };
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) (i++, j++);
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) removed.push(a[i++]!);
    else added.push(b[j++]!);
  }
  removed.push(...a.slice(i));
  added.push(...b.slice(j));
  return { added: added.filter((l) => l.trim() !== ''), removed: removed.filter((l) => l.trim() !== '') };
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/**
 * Who else sees it. "Everyone" shows everyone what the owner could see in the
 * run — the screen asks before sending `all`; the API takes it as decided.
 */
export function shareReport(db: Database.Database, id: number, input: Record<string, unknown>, actor: string): Report {
  const report = getReport(db, id, actor);
  if (report.owner !== actor) throw new DomainError(403, 'Only the owner shares a report');
  const errors: FieldError[] = [];
  const visibility = input.visibility;
  if (visibility !== 'private' && visibility !== 'people' && visibility !== 'all') errors.push({ field: 'visibility', message: 'must be private, people or all' });
  let people: string[] = [];
  if (visibility === 'people') {
    if (!Array.isArray(input.shared_with) || input.shared_with.length === 0 || input.shared_with.length > 50 || !input.shared_with.every((p) => typeof p === 'string' && EMAIL.test(p))) {
      errors.push({ field: 'shared_with', message: 'must list 1 to 50 people by e-mail' });
    } else people = [...new Set(input.shared_with as string[])].sort();
  }
  if (errors.length) throw new DomainError(422, 'Validation failed', errors);
  db.prepare('UPDATE reports SET visibility = ?, shared_with = ? WHERE id = ?').run(visibility, JSON.stringify(people), id);
  event(db, id, 'shared', actor, { visibility, shared_with: people });
  return getReport(db, id, actor);
}

/** Keep a report past RUN_RETENTION_DAYS, or let it go again. */
export function keepReport(db: Database.Database, id: number, kept: boolean, actor: string): Report {
  const report = getReport(db, id, actor);
  if (report.owner !== actor) throw new DomainError(403, 'Only the owner keeps a report');
  db.prepare('UPDATE reports SET kept = ? WHERE id = ?').run(kept ? 1 : 0, id);
  event(db, id, kept ? 'kept' : 'released', actor);
  return getReport(db, id, actor);
}

/** Its owner, or `manage` — who deletes without reading. Returns what the audit trail records. */
export function deleteReport(db: Database.Database, id: number, actor: string, level: AccessLevel): { id: number; owner: string; title: string } {
  const row = reportRow(db, id);
  const report = toReport(db, row);
  if (!mayDeleteReport(report, actor, level)) throw new DomainError(404, 'Report not found');
  event(db, id, 'deleted', actor, { owner: row.owner });
  db.prepare('DELETE FROM reports WHERE id = ?').run(id);
  // Its attachments are part of it.
  dropRunFiles(db, row.run_id);
  return { id, owner: row.owner, title: row.title };
}
