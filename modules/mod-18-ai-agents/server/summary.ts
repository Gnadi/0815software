import type Database from 'better-sqlite3';
import {
  appliedFilters,
  SUMMARY_VERSION,
  type ContextFilter,
  type ModuleSummary,
  type SummaryContext,
  type SummaryItem,
} from '../shared/summary.js';

/**
 * What MOD-18 tells a shell about itself (`shared/summary.ts`,
 * `docs/SHELL-CONTRACT.md`). A shell's board is not one person's, so it
 * carries counts and only reports their owners shared with everyone — never
 * the title of a private report.
 */

export const MODULE_ID = 'mod-18-ai-agents';

const SUPPORTED: ContextFilter[] = ['from', 'to'];
const LIST_LIMIT = 8;

const STATUS = '(SELECT type FROM run_events e WHERE e.run_id = runs.id ORDER BY e.id DESC LIMIT 1)';

export interface SummaryOptions {
  /** Injectable wall clock, so tests stay deterministic. */
  now?: () => Date;
}

export function moduleSummary(db: Database.Database, context: SummaryContext = {}, options: SummaryOptions = {}): ModuleSummary {
  const now = options.now ?? (() => new Date());
  const applied = appliedFilters(context, SUPPORTED);
  const from = context.from ?? new Date(now().getTime() - 7 * 86_400_000).toISOString().slice(0, 10);
  const to = context.to ?? '9999-12-31';
  const inRange = 'substr(created_at, 1, 10) >= ? AND substr(created_at, 1, 10) <= ?';

  const count = (status: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE ${inRange} AND ${STATUS} = ?`).get(from, to, status) as { n: number }).n;
  const failed = count('failed');
  const succeeded = count('succeeded');
  const waiting = count('queued') + count('running') + count('paused');
  const agents = (db.prepare('SELECT COUNT(*) AS n FROM agents').get() as { n: number }).n;
  // A count only: what an agent proposes is its person's business, not the board's.
  const proposals = (
    db.prepare("SELECT COUNT(*) AS n FROM proposals p WHERE (SELECT type FROM proposal_events e WHERE e.proposal_id = p.id ORDER BY e.id DESC LIMIT 1) = 'proposed'").get() as { n: number }
  ).n;

  const shared = db
    .prepare(`SELECT id, title, created_at FROM reports WHERE visibility = 'all' AND ${inRange} ORDER BY id DESC LIMIT ?`)
    .all(from, to, LIST_LIMIT) as { id: number; title: string; created_at: string }[];
  const item = (r: { id: number; title: string; created_at: string }): SummaryItem => ({
    id: String(r.id),
    title: r.title,
    subtitle: null,
    badge: 'REPORT',
    tone: 'neutral',
    at: r.created_at,
    href: `/#report?id=${r.id}`,
  });

  return {
    summary_version: SUMMARY_VERSION,
    module: MODULE_ID,
    generated_at: now().toISOString(),
    tiles: [
      { key: 'failed_runs', label: 'Failed runs', value: String(failed), unit: 'runs', tone: failed > 0 ? 'bad' : 'good', href: '/#runs' },
      { key: 'succeeded_runs', label: 'Runs', value: String(succeeded), unit: 'succeeded', tone: 'neutral', href: '/#runs' },
      { key: 'waiting_runs', label: 'Running', value: String(waiting), unit: 'runs', tone: 'neutral', href: '/#runs' },
      { key: 'agents', label: 'Agents', value: String(agents), unit: 'agents', tone: 'neutral', href: '/#mine' },
      { key: 'proposals_waiting', label: 'Proposals', value: String(proposals), unit: 'waiting', tone: proposals > 0 ? 'warn' : 'neutral', href: '/#proposals' },
    ],
    lists: [{ key: 'shared_reports', label: 'Shared reports', items: shared.map(item), href: '/#reports' }],
    context: { supported: SUPPORTED, applied },
  };
}
