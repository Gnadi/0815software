import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import type { InboxItem } from '../shared/summary.js';
import type { People } from './people.js';
import { said } from './language.js';
import { consume } from './watch.js';
import { watchProposals } from './proposals.js';

/**
 * What waits for one person here (docs/NOTIFICATIONS-PLAN.md): their runs
 * that failed in the last week, and agents they use that have a newer
 * version to look at. Counted from the rows, never a stored counter.
 */

const STATUS = '(SELECT type FROM run_events e WHERE e.run_id = runs.id ORDER BY e.id DESC LIMIT 1)';
const REASON = '(SELECT reason FROM run_events e WHERE e.run_id = runs.id ORDER BY e.id DESC LIMIT 1)';

export function collectInbox(db: Database.Database, person: string, _level: AccessLevel, now = Date.now()): { count: number; items: InboxItem[] } {
  const since = new Date(now - 7 * 86_400_000).toISOString();
  const failed = db
    .prepare(
      `SELECT runs.id, runs.created_at, ${REASON} AS reason, json_extract(a.definition, '$.title') AS title
         FROM runs JOIN agents a ON a.id = runs.agent_id
        WHERE runs.person = ? AND runs.created_at >= ? AND ${STATUS} = 'failed'
        ORDER BY runs.id DESC`,
    )
    .all(person, since) as { id: number; created_at: string; reason: string | null; title: string }[];
  // Paused waiting for them: whenever it was, it waits until they act.
  const paused = db
    .prepare(
      `SELECT runs.id, runs.created_at, json_extract(a.definition, '$.title') AS title
         FROM runs JOIN agents a ON a.id = runs.agent_id
        WHERE runs.person = ? AND ${STATUS} = 'paused'
        ORDER BY runs.id DESC`,
    )
    .all(person) as { id: number; created_at: string; title: string }[];
  const newer = db
    .prepare(
      `SELECT e.id, a.version, json_extract(a.definition, '$.title') AS title, a.updated_at
         FROM executions e JOIN agents a ON a.id = e.agent_id
        WHERE e.person = ? AND a.version > e.version AND a.withdrawn_at IS NULL`,
    )
    .all(person) as { id: number; version: number; title: string; updated_at: string }[];
  const waiting = db
    .prepare(
      `SELECT p.id, p.title, p.created_at, json_extract(a.definition, '$.title') AS agent,
              (SELECT type FROM proposal_events e WHERE e.proposal_id = p.id ORDER BY e.id DESC LIMIT 1) AS status
         FROM proposals p JOIN runs r ON r.id = p.run_id JOIN agents a ON a.id = r.agent_id
        WHERE p.person = ? AND status IN ('proposed', 'unknown')
        ORDER BY p.id DESC`,
    )
    .all(person) as { id: number; title: string; created_at: string; agent: string; status: 'proposed' | 'unknown' }[];
  const items: InboxItem[] = [
    ...waiting.map((p) => ({ id: `proposal-${p.id}`, kind: 'proposal', title: p.status === 'unknown' ? `Outcome unknown, please check: ${p.title}` : `Proposal waiting: ${p.title}`, detail: p.agent, at: p.created_at, href: `/#proposal?id=${p.id}`, tone: 'warn' as const })),
    ...paused.map((r) => ({ id: `paused-${r.id}`, kind: 'paused', title: `Run paused: ${r.title}`, detail: 'Waits for you in the browser — give it back or resume the run', at: r.created_at, href: `/#run?id=${r.id}`, tone: 'warn' as const })),
    ...failed.map((r) => ({ id: `run-${r.id}`, kind: 'failed', title: `Run failed: ${r.title}`, detail: r.reason, at: r.created_at, href: `/#run?id=${r.id}`, tone: 'bad' as const })),
    ...newer.map((e) => ({ id: `version-${e.id}`, kind: 'new_version', title: `New version available: ${e.title}`, detail: `Version ${e.version}`, at: e.updated_at, href: '/#mine', tone: 'warn' as const })),
  ];
  return { count: items.length, items };
}

/**
 * A finished run tells its person: a report is ready, or why it failed. Read
 * from `run_events`, so a run started by the schedule, the button or the
 * interview is told the same way. A trial run is not told — its person is
 * watching it.
 */
export function watchModule(db: Database.Database, people: People): void {
  watchProposals(db, people);
  consume<{ id: number; run_id: number; type: string; reason: string | null }>(db, 'run_events', 'run_events', (e) => {
    if (e.type !== 'failed' && e.type !== 'succeeded' && e.type !== 'paused') return;
    const run = db
      .prepare(`SELECT runs.person, runs.trigger, json_extract(a.definition, '$.title') AS title, (SELECT id FROM reports WHERE run_id = runs.id) AS report
                  FROM runs JOIN agents a ON a.id = runs.agent_id WHERE runs.id = ?`)
      .get(e.run_id) as { person: string; trigger: string; title: string; report: number | null } | undefined;
    if (!run || run.trigger === 'trial') return;
    if (e.type === 'paused') {
      // They were told at once when the wait began; this is the reminder that it now sits still.
      people.notify({
        kind: 'run-paused',
        category: 'alerts',
        urgency: 'digest',
        recipients: [run.person],
        title: 'An agent run is paused, waiting for you',
        detail: run.title,
        href: `/#run?id=${e.run_id}`,
        key: `run-${e.run_id}-paused-${e.id}`,
      });
      return;
    }
    const failed = e.type === 'failed';
    people.notify({
      kind: failed ? 'run-failed' : 'report-ready',
      category: failed ? 'alerts' : 'outcomes',
      urgency: failed ? 'now' : 'digest',
      recipients: [run.person],
      // Lock-screen safe: the agent's title can name a customer.
      title: failed ? 'An agent run failed' : 'An agent wrote a report',
      // The reason in the company's language here: behind the agent's title nothing would recognise it.
      detail: failed ? `${run.title}: ${said(e.reason ?? 'failed')}` : run.title,
      href: failed || run.report === null ? `/#run?id=${e.run_id}` : `/#report?id=${run.report}`,
      key: `run-${e.run_id}-${e.type}`,
    });
  });
}

/** The browser waits for its person: told at once — a run is held up, and a sign-in or a yes cannot wait for the evening digest. */
export function notifyBrowserWaits(people: People, person: string, wait: { session: number; wait: number; reason: string; text: string }): void {
  people.notify({
    kind: 'browser-waiting',
    category: 'approvals',
    urgency: 'now',
    recipients: [person],
    // Lock-screen safe: the page can name a customer.
    title: wait.reason === 'confirm' ? 'Your agent asks for a yes' : 'Your agent’s browser needs you',
    detail: wait.text,
    href: `/#screen?id=${wait.session}`,
    key: `browser-${wait.session}-${wait.wait}`,
  });
}
