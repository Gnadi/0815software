import type Database from 'better-sqlite3';
import type express from 'express';
import type { AuthConfig } from './auth.js';
import { actorOf } from './auth.js';
import { DomainError, nowIso } from './agents.js';
import type { PlatformHooks } from './platform.js';
import type { People } from './people.js';
import { consume } from './watch.js';
import { msg } from '../shared/i18n.js';
import { CONFIRMED_BY_PERSON, type ProposalDetail, type ProposalStatus } from '../shared/types.js';

/**
 * Proposals (docs/AI-AGENTS-PLAN.md § 4 principle 4, invariant 7): an agent
 * reads, and whatever would change something becomes a proposal its person
 * approves — never a write straight from a run. The model calls a writing
 * action like any other; the runner records what it wanted and answers
 * "waiting for approval", and nothing leaves the stack.
 *
 * Only the run's person decides, in this module, with their rights at that
 * moment (a published agent never borrows its author's): they see exactly
 * what would be sent, may change it first — text that goes to someone else
 * is theirs to correct before it does; it goes out as theirs, and
 * carries no "written with AI" of ours (the plan says why) — and approve or
 * reject. Approving runs the action once, through the same host a run uses;
 * PS-05 lets a writing connector action through only when it names the
 * person who approved it, and that is the run's person.
 *
 * A proposal's state is its events, newest wins; the arguments the model
 * proposed and the ones approved are kept until RUN_RETENTION_DAYS blank
 * them, like a run's steps. What a decision says in words — the changed
 * arguments, what the action answered, why it was rejected — stands beside the
 * event, not in it (`proposal_contents`), because the event stays for ever.
 */

const EVENT_TYPES = "'proposed', 'approved', 'rejected', 'executed', 'failed', 'unknown'";

/**
 * A database from before `unknown` refuses it: the events' table is rebuilt
 * with the new CHECK, rows and ids kept, foreign keys OFF as SQLite's own
 * procedure asks (`proposal_contents` points at the ids). The schema below
 * puts the index and the triggers back.
 */
export function allowUnknownOutcome(db: Database.Database): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'proposal_events'").get() as { sql: string } | undefined;
  if (!table || table.sql.includes("'unknown'")) return;
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    db.exec(
      table.sql
        .replace(/^CREATE TABLE "?proposal_events"?/, 'CREATE TABLE proposal_events_rebuilt')
        .replace("'executed', 'failed')", "'executed', 'failed', 'unknown')"),
    );
    db.exec('INSERT INTO proposal_events_rebuilt SELECT * FROM proposal_events');
    db.exec('DROP TABLE proposal_events');
    db.exec('ALTER TABLE proposal_events_rebuilt RENAME TO proposal_events');
    const broken = db.pragma('foreign_key_check') as unknown[];
    if (broken.length > 0) throw new Error(`Rebuilding proposal_events would leave ${broken.length} broken references — the database was not changed`);
  })();
}

/** It was sent, and nobody can say whether it was carried out: no answer came back. */
export class OutcomeUnknown extends Error {}

export function proposalSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS proposals (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id           INTEGER NOT NULL REFERENCES runs(id),
      person           TEXT    NOT NULL,
      action           TEXT    NOT NULL,
      title            TEXT    NOT NULL,
      arguments        TEXT,              -- JSON as the model proposed it; NULL after retention
      final_arguments  TEXT,              -- JSON as the person approved it, set once
      created_at       TEXT    NOT NULL
    );
    CREATE TABLE IF NOT EXISTS proposal_events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      proposal_id  INTEGER NOT NULL REFERENCES proposals(id),
      type         TEXT    NOT NULL CHECK (type IN (${EVENT_TYPES})),
      detail       TEXT,
      actor        TEXT    NOT NULL,
      at           TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_proposals_person ON proposals(person, id);
    CREATE INDEX IF NOT EXISTS idx_proposal_events ON proposal_events(proposal_id, id);
    CREATE TRIGGER IF NOT EXISTS proposal_events_append_only BEFORE UPDATE ON proposal_events
      BEGIN SELECT RAISE(ABORT, 'proposal_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS proposal_events_no_delete BEFORE DELETE ON proposal_events
      BEGIN SELECT RAISE(ABORT, 'proposal_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS proposals_no_delete BEFORE DELETE ON proposals
      BEGIN SELECT RAISE(ABORT, 'a proposal is never deleted'); END;
    -- What was proposed never changes; what was approved is written once.
    -- Retention may only blank both.
    CREATE TRIGGER IF NOT EXISTS proposals_unchanged BEFORE UPDATE ON proposals
      WHEN NEW.run_id != OLD.run_id OR NEW.person != OLD.person OR NEW.action != OLD.action
        OR NEW.title != OLD.title OR NEW.created_at != OLD.created_at
        OR (NEW.arguments IS NOT NULL AND NEW.arguments IS NOT OLD.arguments)
        OR (NEW.final_arguments IS NOT NULL AND OLD.final_arguments IS NOT NULL AND NEW.final_arguments != OLD.final_arguments)
      BEGIN SELECT RAISE(ABORT, 'a proposal never changes'); END;
    CREATE TABLE IF NOT EXISTS proposal_contents (
      event_id  INTEGER PRIMARY KEY REFERENCES proposal_events(id),
      content   TEXT    NOT NULL           -- JSON; deleted by retention
    );
  `);
  // Until now the words stood in the event itself, where nothing could take them out.
  const inEvents = "actor <> 'retention' AND detail IS NOT NULL AND detail <> '{\"changed\":true}'";
  if (db.prepare(`SELECT 1 FROM proposal_events WHERE ${inEvents} LIMIT 1`).get()) {
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'proposal_events_append_only'").get() as { sql: string };
    db.transaction(() => {
      db.exec(`
        DROP TRIGGER proposal_events_append_only;
        INSERT INTO proposal_contents (event_id, content) SELECT id, json_remove(detail, '$.changed') FROM proposal_events WHERE ${inEvents};
        UPDATE proposal_events SET detail = CASE WHEN json_extract(detail, '$.changed') THEN '{"changed":true}' END WHERE ${inEvents};
        ${sql};
      `);
    })();
  }
}

const STATUS = '(SELECT type FROM proposal_events e WHERE e.proposal_id = proposals.id ORDER BY e.id DESC LIMIT 1)';

interface ProposalRow {
  id: number;
  run_id: number;
  person: string;
  action: string;
  title: string;
  arguments: string | null;
  final_arguments: string | null;
  created_at: string;
  status: ProposalStatus;
  agent_title: string;
}

function addEvent(db: Database.Database, id: number, type: ProposalStatus, actor: string, detail: Record<string, unknown> | null = null, content: Record<string, unknown> | null = null): void {
  const { lastInsertRowid } = db
    .prepare('INSERT INTO proposal_events (proposal_id, type, detail, actor, at) VALUES (?, ?, ?, ?, ?)')
    .run(id, type, detail ? JSON.stringify(detail) : null, actor, nowIso());
  if (content) db.prepare('INSERT INTO proposal_contents (event_id, content) VALUES (?, ?)').run(lastInsertRowid, JSON.stringify(content));
}

/** The runner's half: what the model wanted, recorded and answered — nothing carried out. */
export function createProposal(db: Database.Database, p: { runId: number; person: string; action: string; title: string; arguments: unknown }): number {
  return db.transaction(() => {
    const info = db
      .prepare('INSERT INTO proposals (run_id, person, action, title, arguments, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(p.runId, p.person, p.action, p.title.slice(0, 200), JSON.stringify(p.arguments ?? {}), nowIso());
    const id = Number(info.lastInsertRowid);
    addEvent(db, id, 'proposed', 'runner');
    return id;
  })();
}

const SELECT = `SELECT proposals.*, ${STATUS} AS status, json_extract(a.definition, '$.title') AS agent_title
                  FROM proposals JOIN runs r ON r.id = proposals.run_id JOIN agents a ON a.id = r.agent_id`;

function detailOf(db: Database.Database, row: ProposalRow): ProposalDetail {
  const events = (
    db
      .prepare('SELECT e.type, e.detail, c.content, e.actor, e.at FROM proposal_events e LEFT JOIN proposal_contents c ON c.event_id = e.id WHERE e.proposal_id = ? ORDER BY e.id')
      .all(row.id) as { type: ProposalStatus; detail: string | null; content: string | null; actor: string; at: string }[]
  ).map(({ content, ...e }) => ({
    ...e,
    detail: e.detail || content ? ({ ...JSON.parse(e.detail ?? '{}'), ...JSON.parse(content ?? '{}') } as Record<string, unknown>) : null,
  }));
  const last = events[events.length - 1]!;
  // `final_arguments` is written once, at the first approval; what a later one
  // changed stands with its event. What was sent last is what counts — and what
  // "approve again" starts from: with the first version there, a corrected
  // amount went out wrong the second time. Retention blanks both.
  const approved = events.filter((e) => e.type === 'approved' && e.detail?.arguments);
  const corrected = approved[approved.length - 1]?.detail?.arguments as Record<string, unknown> | undefined;
  return {
    id: row.id,
    run_id: row.run_id,
    agent_title: row.agent_title,
    person: row.person,
    action: row.action,
    title: row.title,
    arguments: row.arguments === null ? null : (JSON.parse(row.arguments) as Record<string, unknown>),
    final_arguments: corrected ?? (row.final_arguments === null ? null : (JSON.parse(row.final_arguments) as Record<string, unknown>)),
    status: row.status,
    reason: last.type === 'rejected' || last.type === 'failed' || last.type === 'unknown' ? String(last.detail?.reason ?? last.detail?.error ?? '') || null : null,
    created_at: row.created_at,
    decided_at: last.type === 'proposed' ? null : last.at,
    events,
  };
}

/** A proposal is its person's: anyone else gets a 404, as if it did not exist. */
export function getProposal(db: Database.Database, id: number, actor: string): ProposalDetail {
  const row = db.prepare(`${SELECT} WHERE proposals.id = ?`).get(id) as ProposalRow | undefined;
  if (!row || row.person !== actor) throw new DomainError(404, 'Proposal not found');
  return detailOf(db, row);
}

export function listProposals(db: Database.Database, person: string, filter: { status?: ProposalStatus; runId?: number; limit: number; offset: number }): { proposals: ProposalDetail[]; total: number } {
  const where = ['proposals.person = ?'];
  const args: unknown[] = [person];
  if (filter.status) (where.push(`${STATUS} = ?`), args.push(filter.status));
  if (filter.runId !== undefined) (where.push('proposals.run_id = ?'), args.push(filter.runId));
  const clause = where.join(' AND ');
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM proposals WHERE ${clause}`).get(...args) as { n: number }).n;
  const rows = db.prepare(`${SELECT} WHERE ${clause} ORDER BY proposals.id DESC LIMIT ? OFFSET ?`).all(...args, filter.limit, filter.offset) as ProposalRow[];
  return { proposals: rows.map((r) => detailOf(db, r)), total };
}

export function pendingCount(db: Database.Database, person: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM proposals WHERE person = ? AND ${STATUS} = 'proposed'`).get(person) as { n: number }).n;
}

/** Carrying out an approved proposal: the same host a run uses, for its person. */
export interface ProposalExecutor {
  /**
   * `key`: with the same one an action is carried out once, however often it
   * is asked for; `repeat` sends it again although nobody knows how the last
   * attempt ended. Throws OutcomeUnknown when no answer came back.
   */
  execute(person: string, action: string, args: Record<string, unknown>, ref: string, once: { key: string; repeat: boolean }): Promise<{ output: string }>;
}

/** What its person can still decide: undecided, failed, or sent without an answer. */
const OPEN: readonly ProposalStatus[] = ['proposed', 'failed', 'unknown'];

/** The status inside a sentence: marked, so that the sentence is translated whole. */
const STATE: Record<ProposalStatus, string> = { proposed: msg('proposed'), approved: msg('approved'), rejected: msg('rejected'), executed: msg('executed'), failed: msg('failed'), unknown: msg('unknown') };
const decided = (status: ProposalStatus): DomainError => {
  const state = STATE[status];
  return new DomainError(409, `The proposal was already ${state}`);
};

/** The longest excerpt of what a carried-out action answered that is kept with it. */
const RESULT_EXCERPT = 500;

/**
 * Approve and carry out, once. The state moves to `approved` before anything
 * is sent — synchronously, so a second click cannot pass the check while the
 * first is on its way — then to `executed` or `failed`; a failed one may be
 * approved again (with changed arguments, say).
 *
 * No answer is not a failure: the mail may have gone out. Such a proposal is
 * `unknown`, and approving it again takes `repeat` — its person looked, and it
 * is not there. The same key goes with every attempt, so PS-05 also answers
 * "already done" when the answer was all that got lost.
 */
export async function approveProposal(
  db: Database.Database,
  executor: ProposalExecutor | null,
  id: number,
  actor: string,
  edited: unknown,
  repeat = false,
): Promise<ProposalDetail> {
  const before = getProposal(db, id, actor);
  if (!OPEN.includes(before.status)) throw decided(before.status);
  if (before.status === 'unknown' && !repeat) throw new DomainError(409, 'It may already have been carried out — check there first, then confirm it or send it again');
  if (before.arguments === null) throw new DomainError(409, 'The proposal expired — its content is gone');
  if (!executor) throw new DomainError(503, 'Nothing here can carry out this action');
  let args = before.final_arguments ?? before.arguments;
  if (edited !== undefined) {
    if (edited === null || typeof edited !== 'object' || Array.isArray(edited)) throw new DomainError(422, 'Validation failed', [{ field: 'arguments', message: 'must be an object' }]);
    if (JSON.stringify(edited).length > 100_000) throw new DomainError(422, 'Validation failed', [{ field: 'arguments', message: 'is too large' }]);
    args = edited as Record<string, unknown>;
  }
  const changed = JSON.stringify(args) !== JSON.stringify(before.arguments);
  db.transaction(() => {
    const status = (db.prepare(`SELECT ${STATUS} AS s FROM proposals WHERE id = ?`).get(id) as { s: ProposalStatus }).s;
    if (!OPEN.includes(status)) throw decided(status);
    // final_arguments is written once: what a later approval changed goes with its event.
    if (before.final_arguments === null) db.prepare('UPDATE proposals SET final_arguments = ? WHERE id = ?').run(JSON.stringify(args), id);
    addEvent(db, id, 'approved', actor, changed ? { changed: true } : null, before.final_arguments !== null && JSON.stringify(args) !== JSON.stringify(before.final_arguments) ? { arguments: args } : null);
  })();
  try {
    const result = await executor.execute(before.person, before.action, args, `mod-18:proposal-${id}`, {
      // The date with the number: a restored database gives the same numbers out again.
      key: `mod-18:proposal-${id}:${before.created_at}`,
      repeat: before.status === 'unknown',
    });
    addEvent(db, id, 'executed', actor, null, { result: result.output.slice(0, RESULT_EXCERPT) });
  } catch (err) {
    addEvent(db, id, err instanceof OutcomeUnknown ? 'unknown' : 'failed', actor, null, { error: (err as Error).message.slice(0, 500) });
  }
  return getProposal(db, id, actor);
}

export function rejectProposal(db: Database.Database, id: number, actor: string, reason: unknown): ProposalDetail {
  return db.transaction(() => {
    const before = getProposal(db, id, actor);
    if (!OPEN.includes(before.status)) throw decided(before.status);
    addEvent(db, id, 'rejected', actor, null, { reason: typeof reason === 'string' && reason.trim() !== '' ? reason.trim().slice(0, 500) : msg('rejected') });
    return getProposal(db, id, actor);
  })();
}

/** Its person looked: it was carried out, only the answer got lost. */
export function confirmProposal(db: Database.Database, id: number, actor: string): ProposalDetail {
  return db.transaction(() => {
    const before = getProposal(db, id, actor);
    if (before.status !== 'unknown') {
      const state = STATE[before.status];
      throw new DomainError(409, `Only a proposal without a known outcome is confirmed — this one is ${state}`);
    }
    addEvent(db, id, 'executed', actor, null, { result: CONFIRMED_BY_PERSON });
    return getProposal(db, id, actor);
  })();
}

/**
 * What the last process was carrying out when it stopped: `approved` for ever,
 * with no button to go on. Whether it went out, nobody here knows.
 */
export function recoverProposals(db: Database.Database): number {
  const stuck = db.prepare(`SELECT id FROM proposals WHERE ${STATUS} = 'approved'`).all() as { id: number }[];
  for (const { id } of stuck) addEvent(db, id, 'unknown', 'runner', null, { error: 'Interrupted by a restart while it was being carried out' });
  return stuck.length;
}

/**
 * RUN_RETENTION_DAYS: an undecided proposal that old is rejected as expired,
 * and every decided one loses its content; who, what action and the
 * decisions stay.
 */
export function purgeOldProposals(db: Database.Database, days: number, now = Date.now()): number {
  const cutoff = new Date(now - days * 86_400_000).toISOString();
  const stale = db.prepare(`SELECT id FROM proposals WHERE created_at < ? AND ${STATUS} = 'proposed'`).all(cutoff) as { id: number }[];
  for (const { id } of stale) addEvent(db, id, 'rejected', 'retention', { reason: msg(`expired after ${days} days`) });
  db.prepare('DELETE FROM proposal_contents WHERE event_id IN (SELECT e.id FROM proposal_events e JOIN proposals p ON p.id = e.proposal_id WHERE p.created_at < ?)').run(cutoff);
  return db.prepare('UPDATE proposals SET arguments = NULL, final_arguments = NULL WHERE created_at < ? AND (arguments IS NOT NULL OR final_arguments IS NOT NULL)').run(cutoff).changes;
}

/** A new proposal tells its person where they are working (PS-03); trial runs too — they are watched, but the decision still waits. */
export function watchProposals(db: Database.Database, people: People): void {
  consume<{ id: number; proposal_id: number; type: string }>(db, 'proposal_events', 'proposal_events', (e) => {
    if (e.type !== 'proposed') return;
    const p = db.prepare(`${SELECT} WHERE proposals.id = ?`).get(e.proposal_id) as ProposalRow | undefined;
    if (!p) return;
    people.notify({
      kind: 'proposal-waiting',
      category: 'approvals',
      // Collected, not at once (docs/NOTIFICATIONS-PLAN.md rule 3): nothing
      // harms while it waits — it is not carried out until approved — and the
      // badge counts it until it is decided.
      urgency: 'digest',
      recipients: [p.person],
      // Lock-screen safe: what the agent wants to do can name a customer.
      title: 'An agent proposes an action',
      detail: `${p.agent_title}: ${p.title}`,
      href: `/#proposal?id=${p.id}`,
      key: `proposal-${p.id}`,
    });
  });
}

const idOf = (req: express.Request) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n <= 0) throw new DomainError(404, 'Proposal not found');
  return n;
};

export const PROPOSAL_STATUSES: readonly ProposalStatus[] = ['proposed', 'approved', 'rejected', 'executed', 'failed', 'unknown'];

export function mountProposals(app: express.Express, opts: { db: Database.Database; auth: AuthConfig; platform: PlatformHooks; executor: ProposalExecutor | null }): void {
  const { db, auth, platform, executor } = opts;
  const audit = (res: express.Response, action: string, p: ProposalDetail) =>
    void platform.audit({ actor: actorOf(res, auth), action: `proposal.${action}`, resource: `proposal:${p.id}`, after: { action: p.action, run: p.run_id, status: p.status } });

  app.get('/api/proposals', (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const status = q.status && (PROPOSAL_STATUSES as readonly string[]).includes(q.status) ? (q.status as ProposalStatus) : undefined;
    const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 200);
    const offset = Math.max(Number(q.offset ?? 0) || 0, 0);
    const runId = q.run_id && /^\d+$/.test(q.run_id) ? Number(q.run_id) : undefined;
    res.json({ ...listProposals(db, actorOf(res, auth), { status, runId, limit, offset }), limit, offset });
  });

  app.get('/api/proposals/:id', (req, res) => {
    res.json({ proposal: getProposal(db, idOf(req), actorOf(res, auth)) });
  });

  app.post('/api/proposals/:id/approve', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const p = await approveProposal(db, executor, idOf(req), actorOf(res, auth), body.arguments, body.repeat === true);
    audit(res, p.status, p);
    res.json({ proposal: p });
  });

  app.post('/api/proposals/:id/confirm', (req, res) => {
    const p = confirmProposal(db, idOf(req), actorOf(res, auth));
    audit(res, 'confirmed', p);
    res.json({ proposal: p });
  });

  app.post('/api/proposals/:id/reject', (req, res) => {
    const p = rejectProposal(db, idOf(req), actorOf(res, auth), ((req.body ?? {}) as Record<string, unknown>).reason);
    audit(res, 'rejected', p);
    res.json({ proposal: p });
  });
}
