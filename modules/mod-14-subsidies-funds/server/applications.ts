import type Database from 'better-sqlite3';
import { businessDate } from './business-date.js';
import { msg } from '../shared/i18n.js';
import { awardState, fmtEur, fundingCapCents, type AwardSums } from '../shared/money.js';
import {
  APPLICATION_STATUSES,
  type ApplicationDetail,
  type ApplicationEvent,
  type ApplicationRow,
  type ApplicationStatus,
  type AwardCorrection,
  type CorrectionKind,
  type Dashboard,
  type Obligation,
  type ObligationDeadlineItem,
  type PortfolioTotals,
  type ProgramDeadlineItem,
  type Tranche,
} from '../shared/types.js';
import { DomainError, nowIso, requireRow } from './core.js';
import { getProgramRow } from './programs.js';
import { AT_RISK_DAYS, deadlineState, obligationState } from './reporting-config.js';
import { allowedTransitions, canTransition, INITIAL_STATUS, STATUS_WORDS } from './status-config.js';

/** A LIKE pattern that matches the term literally — see the ESCAPE clauses below. */
export function likeTerm(term: string): string {
  return `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

// ── Stored rows ────────────────────────────────────────────────────────
interface ApplicationStoredRow {
  id: number;
  ref: string;
  program_id: number;
  title: string;
  status: ApplicationStatus;
  eligible_costs_cents: number;
  requested_amount_cents: number;
  approved_amount_cents: number | null;
  submission_date: string | null;
  reference: string | null;
  notes: string | null;
  created_at: string;
  submitted_funding_rate: number | null;
  submitted_max_grant_cents: number | null;
}

export function getApplicationRow(db: Database.Database, id: number): ApplicationStoredRow {
  return requireRow(
    db.prepare('SELECT * FROM applications WHERE id = ?').get(id) as ApplicationStoredRow | undefined,
    msg('Application'),
  );
}

// ── Derived money helpers ──────────────────────────────────────────────
/** The rows of an award added up, for the application `a` — corrections taken back count for nothing. */
const AWARD_SUMS_SQL = `
  (SELECT COALESCE(SUM(c.amount_cents), 0) FROM corrections_in_force c WHERE c.application_id = a.id AND c.kind = 'reduction') AS reduced_cents,
  (SELECT COALESCE(SUM(c.amount_cents), 0) FROM corrections_in_force c WHERE c.application_id = a.id AND c.kind = 'repayment') AS repaid_cents,
  (SELECT COALESCE(SUM(d.amount_cents), 0) FROM disbursements d WHERE d.application_id = a.id
      AND NOT EXISTS (SELECT 1 FROM corrections_in_force c WHERE c.disbursement_id = d.id)) AS received_cents`;

function awardSums(db: Database.Database, applicationId: number): AwardSums {
  return db.prepare(`SELECT a.approved_amount_cents, ${AWARD_SUMS_SQL} FROM applications a WHERE a.id = ?`).get(applicationId) as AwardSums;
}

function tranchesOf(db: Database.Database, applicationId: number): Tranche[] {
  const rows = db
    .prepare(
      `SELECT d.*, EXISTS (SELECT 1 FROM corrections_in_force c WHERE c.disbursement_id = d.id) AS cancelled
         FROM disbursements d WHERE d.application_id = ? ORDER BY d.disbursed_on, d.id`,
    )
    .all(applicationId) as (Omit<Tranche, 'cancelled'> & { cancelled: number })[];
  return rows.map((row) => ({ ...row, cancelled: row.cancelled === 1 }));
}

function correctionsOf(db: Database.Database, applicationId: number): AwardCorrection[] {
  const rows = db
    .prepare(
      `SELECT c.id, c.kind, c.amount_cents, c.disbursement_id, c.correction_id, c.effective_on, c.reason, c.actor, c.created_at,
              EXISTS (SELECT 1 FROM award_corrections x WHERE x.correction_id = c.id) AS cancelled
         FROM award_corrections c WHERE c.application_id = ? ORDER BY c.id`,
    )
    .all(applicationId) as (Omit<AwardCorrection, 'cancelled'> & { cancelled: number })[];
  return rows.map((row) => ({ ...row, cancelled: row.cancelled === 1 }));
}

interface ObligationStoredRow {
  id: number;
  application_id: number;
  title: string;
  due_date: string;
  done: number;
  done_at: string | null;
  created_at: string;
}

function obligationsOf(db: Database.Database, applicationId: number, nowMs: number): Obligation[] {
  const rows = db
    .prepare('SELECT * FROM obligations WHERE application_id = ? ORDER BY due_date, id')
    .all(applicationId) as ObligationStoredRow[];
  return rows.map((row) => ({
    id: row.id,
    application_id: row.application_id,
    title: row.title,
    due_date: row.due_date,
    done: row.done === 1,
    done_at: row.done_at,
    state: obligationState(row.due_date, row.done === 1, nowMs),
    created_at: row.created_at,
  }));
}

function eventsOf(db: Database.Database, applicationId: number): ApplicationEvent[] {
  const rows = db
    .prepare('SELECT * FROM application_events WHERE application_id = ? ORDER BY created_at, id')
    .all(applicationId) as {
    id: number;
    type: 'created' | 'status_change';
    from_status: ApplicationStatus | null;
    to_status: ApplicationStatus;
    actor: string;
    note: string | null;
    approved_amount_cents: number | null;
    created_at: string;
  }[];
  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    from_status: row.from_status,
    to_status: row.to_status,
    actor: row.actor,
    note: row.note,
    approved_amount_cents: row.approved_amount_cents,
    created_at: row.created_at,
  }));
}

// ── Row / detail builders (all derived) ────────────────────────────────
/**
 * An application with everything a row shows already joined in: its programme,
 * the sums of its award and its latest event — so a list is one statement, not
 * four queries per application.
 */
type JoinedRow = ApplicationStoredRow &
  AwardSums & {
    program_name: string;
    funding_body: string;
    funding_rate: number;
    max_grant_cents: number;
    latest: string;
  };

const JOINED_SQL = `SELECT a.*, p.name AS program_name, p.funding_body,
         COALESCE(a.submitted_funding_rate, p.funding_rate) AS funding_rate,
         COALESCE(a.submitted_max_grant_cents, p.max_grant_cents) AS max_grant_cents,
         ${AWARD_SUMS_SQL},
         MAX(COALESCE((SELECT MAX(e.created_at) FROM application_events e WHERE e.application_id = a.id), a.created_at),
             COALESCE((SELECT MAX(c.created_at) FROM award_corrections c WHERE c.application_id = a.id), a.created_at)) AS latest
    FROM applications a JOIN programs p ON p.id = a.program_id`;

function rowOf(app: JoinedRow): ApplicationRow {
  const award = awardState(app);
  return {
    id: app.id,
    ref: app.ref,
    program_id: app.program_id,
    program_name: app.program_name,
    funding_body: app.funding_body,
    title: app.title,
    status: app.status,
    eligible_costs_cents: app.eligible_costs_cents,
    requested_amount_cents: app.requested_amount_cents,
    funding_rate: app.funding_rate,
    max_grant_cents: app.max_grant_cents,
    funding_cap_cents: fundingCapCents(app.eligible_costs_cents, app.funding_rate, app.max_grant_cents),
    approved_amount_cents: app.approved_amount_cents,
    granted_cents: award.granted,
    disbursed_cents: award.disbursed,
    remaining_cents: award.remaining,
    repayable_cents: award.repayable,
    fully_disbursed: award.granted !== null && award.disbursed === award.granted,
    submission_date: app.submission_date,
    reference: app.reference,
    created_at: app.created_at,
    updated_at: app.latest,
  };
}

export function applicationDetail(db: Database.Database, id: number, nowMs: number): ApplicationDetail {
  const app = getApplicationRow(db, id);
  const program = getProgramRow(db, app.program_id);
  return {
    ...rowOf(db.prepare(`${JOINED_SQL} WHERE a.id = ?`).get(id) as JoinedRow),
    notes: app.notes,
    program_status: program.status,
    events: eventsOf(db, id),
    tranches: tranchesOf(db, id),
    corrections: correctionsOf(db, id),
    obligations: obligationsOf(db, id, nowMs),
    allowed_transitions: allowedTransitions(app.status),
  };
}

export interface ListOpts {
  status?: ApplicationStatus;
  programId?: number;
  search?: string;
}

/** The filters in SQL, so a page and its total are right. */
function applicationWhere(opts: ListOpts): { where: string; params: Record<string, unknown> } {
  const clauses: string[] = [];
  const params: Record<string, unknown> = {};
  const search = opts.search?.trim();
  if (search) {
    clauses.push('(a.ref LIKE @s ESCAPE \'\\\' OR a.title LIKE @s ESCAPE \'\\\' OR a.reference LIKE @s ESCAPE \'\\\')');
    params.s = likeTerm(search);
  }
  if (opts.status) {
    clauses.push('a.status = @status');
    params.status = opts.status;
  }
  if (opts.programId) {
    clauses.push('a.program_id = @programId');
    params.programId = opts.programId;
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/** Every matching application, newest first — for the shell summary and a programme's page. */
export function listApplications(db: Database.Database, opts: ListOpts = {}): ApplicationRow[] {
  const { where, params } = applicationWhere(opts);
  return (db.prepare(`${JOINED_SQL} ${where} ORDER BY a.created_at DESC, a.id DESC`).all(params) as JoinedRow[]).map(rowOf);
}

/** One page of applications, newest first. */
export function listApplicationsPage(
  db: Database.Database,
  opts: ListOpts,
  page: { limit: number; offset: number },
): { applications: ApplicationRow[]; total: number } {
  const { where, params } = applicationWhere(opts);
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM applications a ${where}`).get(params) as { total: number };
  const rows = db
    .prepare(`${JOINED_SQL} ${where} ORDER BY a.created_at DESC, a.id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, ...page }) as JoinedRow[];
  return { applications: rows.map(rowOf), total };
}

export function applicationsForProgram(db: Database.Database, programId: number): ApplicationRow[] {
  return listApplications(db, { programId });
}

// ── Writes ─────────────────────────────────────────────────────────────
export interface ApplicationInput {
  programId: number;
  title: string;
  eligibleCostsCents: number;
  requestedAmountCents: number;
  submissionDate: string | null;
  reference: string | null;
  notes: string | null;
  createdAt?: string;
}

/**
 * The sanity rule (documented + tested): the amount we request may not exceed
 * what the program can give for our eligible costs — its funding rate, and its
 * maximum grant. We REJECT an over-cap request with 422 rather than silently
 * capping it.
 */
function assertWithinCap(
  program: { funding_rate: number; max_grant_cents: number },
  input: { eligibleCostsCents: number; requestedAmountCents: number },
): void {
  const cap = fundingCapCents(input.eligibleCostsCents, program.funding_rate, program.max_grant_cents);
  if (input.requestedAmountCents > cap) {
    throw new DomainError(422, 'Validation failed', [
      {
        field: 'requested_amount_cents',
        message: `Requested amount exceeds the funding cap (${fmtEur(cap)}: ${program.funding_rate}% of the eligible costs, at most ${fmtEur(program.max_grant_cents)})`,
      },
    ]);
  }
}

/**
 * Create a draft application. The ref (APP-<year>-<seq>) is assigned from a
 * per-year counter in the same transaction as the insert. The opening
 * `created` event starts the append-only timeline; the application sits in
 * INITIAL_STATUS. That event names the person: they are who the application's
 * deadlines are told to (server/inbox-rules.ts).
 */
export function createApplication(db: Database.Database, input: ApplicationInput, actor: string): number {
  const program = getProgramRow(db, input.programId);
  assertWithinCap(program, input);
  const createdAt = input.createdAt ?? nowIso();
  const year = Number(businessDate(new Date(createdAt)).slice(0, 4));
  return db.transaction(() => {
    const counter = db
      .prepare(
        `INSERT INTO application_counters (year, last_seq) VALUES (?, 1)
         ON CONFLICT (year) DO UPDATE SET last_seq = last_seq + 1
         RETURNING last_seq`,
      )
      .get(year) as { last_seq: number };
    const ref = `APP-${year}-${String(counter.last_seq).padStart(4, '0')}`;
    const info = db
      .prepare(
        `INSERT INTO applications
          (ref, program_id, title, status, eligible_costs_cents, requested_amount_cents, submission_date, reference, notes, created_at)
         VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ref,
        input.programId,
        input.title,
        input.eligibleCostsCents,
        input.requestedAmountCents,
        input.submissionDate,
        input.reference,
        input.notes,
        createdAt,
      );
    const appId = Number(info.lastInsertRowid);
    db.prepare(
      `INSERT INTO application_events (application_id, type, from_status, to_status, actor, note, created_at)
       VALUES (?, 'created', NULL, 'draft', ?, NULL, ?)`,
    ).run(appId, actor, createdAt);
    return appId;
  })();
}

/**
 * Replace a draft's editable fields. A submitted (or further) application is
 * frozen — its numbers are what the funding body saw — so editing one is a
 * 409. The funding-cap rule is re-checked here too.
 */
export function updateApplication(db: Database.Database, id: number, input: ApplicationInput): void {
  const app = getApplicationRow(db, id);
  if (app.status !== 'draft') {
    const status = STATUS_WORDS[app.status];
    throw new DomainError(409, `${app.ref} is ${status} and frozen — only drafts can be edited`);
  }
  const program = getProgramRow(db, input.programId);
  assertWithinCap(program, input);
  db.prepare(
    `UPDATE applications SET
       program_id = ?, title = ?, eligible_costs_cents = ?, requested_amount_cents = ?,
       submission_date = ?, reference = ?, notes = ?
     WHERE id = ?`,
  ).run(
    input.programId,
    input.title,
    input.eligibleCostsCents,
    input.requestedAmountCents,
    input.submissionDate,
    input.reference,
    input.notes,
    id,
  );
}

/** Only a never-moved draft can be deleted; anything with history cannot. */
export function deleteApplication(db: Database.Database, id: number): void {
  const app = getApplicationRow(db, id);
  if (app.status !== 'draft') {
    throw new DomainError(409, `${app.ref} has history and cannot be deleted — the timeline is append-only`);
  }
  db.prepare('DELETE FROM applications WHERE id = ?').run(id);
}

export interface TransitionInput {
  to: ApplicationStatus;
  actor: string;
  note: string | null;
  approvedAmountCents?: number | null;
  at?: string;
}

/**
 * Move an application to a new status. Illegal transition → 422 (the legal
 * moves live in status-config.ts). Approving requires an approved_amount
 * that is > 0 and ≤ the program's max grant, else 422; that amount is
 * frozen on both the application row and the timeline event, in one
 * transaction. Every move appends an event — the timeline is never mutated.
 *
 * Leaving draft fixes the program's rate and maximum on the application: what
 * was applied for is judged by the terms of that round, also after the next
 * one changed them.
 */
export function transitionApplication(db: Database.Database, id: number, input: TransitionInput): void {
  const app = getApplicationRow(db, id);
  if (!canTransition(app.status, input.to)) {
    const [status, to] = [STATUS_WORDS[app.status], STATUS_WORDS[input.to]];
    throw new DomainError(422, 'Validation failed', [
      {
        field: 'to',
        message: `Illegal transition ${status} → ${to} (allowed: ${allowedTransitions(app.status).map((s) => STATUS_WORDS[s]).join(', ') || msg('none — terminal')})`,
      },
    ]);
  }
  const at = input.at ?? nowIso();

  const program = getProgramRow(db, app.program_id);
  // The program may have changed since the draft was last saved.
  if (input.to === 'submitted') {
    assertWithinCap(program, { eligibleCostsCents: app.eligible_costs_cents, requestedAmountCents: app.requested_amount_cents });
  }

  let approvedAmount: number | null = null;
  if (input.to === 'approved') {
    const maxGrant = app.submitted_max_grant_cents ?? program.max_grant_cents;
    const amount = input.approvedAmountCents;
    if (amount === undefined || amount === null || !Number.isInteger(amount) || amount <= 0) {
      throw new DomainError(422, 'Validation failed', [
        { field: 'approved_amount_cents', message: 'Approval requires a positive approved_amount_cents (integer)' },
      ]);
    }
    if (amount > maxGrant) {
      throw new DomainError(422, 'Validation failed', [
        {
          field: 'approved_amount_cents',
          message: `Approved amount exceeds the program's max grant (${fmtEur(maxGrant)})`,
        },
      ]);
    }
    approvedAmount = amount;
  }

  db.transaction(() => {
    if (app.status === 'draft') {
      db.prepare('UPDATE applications SET submitted_funding_rate = ?, submitted_max_grant_cents = ? WHERE id = ?').run(
        program.funding_rate,
        program.max_grant_cents,
        id,
      );
    }
    // Draft → submitted stamps a submission_date if we didn't record one.
    if (input.to === 'submitted' && app.submission_date === null) {
      // The business date of the instant: at 00:30 the UTC day is still yesterday.
      db.prepare('UPDATE applications SET submission_date = ? WHERE id = ?').run(businessDate(new Date(at)), id);
    }
    if (approvedAmount !== null) {
      db.prepare('UPDATE applications SET status = ?, approved_amount_cents = ? WHERE id = ?').run(
        input.to,
        approvedAmount,
        id,
      );
    } else {
      db.prepare('UPDATE applications SET status = ? WHERE id = ?').run(input.to, id);
    }
    db.prepare(
      `INSERT INTO application_events
        (application_id, type, from_status, to_status, actor, note, approved_amount_cents, created_at)
       VALUES (?, 'status_change', ?, ?, ?, ?, ?, ?)`,
    ).run(id, app.status, input.to, input.actor, input.note, approvedAmount, at);
  })();
}

// ── Disbursements (append-only tranches; derived remaining) ─────────────
export interface TrancheInput {
  disbursedOn: string;
  amountCents: number;
  reference: string | null;
  note: string | null;
  at?: string;
}

function requireApproved(db: Database.Database, id: number, what: string): ApplicationStoredRow {
  const app = getApplicationRow(db, id);
  const status = STATUS_WORDS[app.status];
  if (app.status !== 'approved') throw new DomainError(409, `${app.ref} is ${status} — ${what}`);
  return app;
}

/**
 * Record a tranche of money we received. Only an APPROVED application can
 * be disbursed against (else 409). The remaining balance is derived
 * (approved − reductions − received); a tranche that would exceed it is
 * rejected with 422 INSIDE the transaction, so nothing is written.
 */
export function recordTranche(db: Database.Database, id: number, input: TrancheInput): void {
  requireApproved(db, id, msg('only approved applications can be disbursed against'));
  db.transaction(() => {
    const remaining = awardState(awardSums(db, id)).remaining ?? 0;
    if (input.amountCents > remaining) {
      throw new DomainError(422, 'Validation failed', [
        { field: 'amount_cents', message: `A tranche of ${fmtEur(input.amountCents)} exceeds what is still to come of the grant (${fmtEur(remaining)})` },
      ]);
    }
    db.prepare(
      `INSERT INTO disbursements (application_id, disbursed_on, amount_cents, reference, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, input.disbursedOn, input.amountCents, input.reference, input.note, input.at ?? nowIso());
  })();
}

// ── Corrections after the award (append-only) ──────────────────────────
export interface CorrectionInput {
  kind: CorrectionKind;
  /** For a reduction and a repayment; the other two take the amount of what they cancel. */
  amountCents: number | null;
  /** tranche_cancelled: which tranche. */
  trancheId: number | null;
  /** cancelled: which correction. */
  correctionId: number | null;
  effectiveOn: string;
  reason: string;
  actor: string;
  at?: string;
}

/**
 * A grant is often cut after the proof of use, and money paid out has to go
 * back. The approval and the tranches stay as they were recorded; each change
 * is a row of its own with a reason and the person.
 *
 * Refused is what cannot have happened: reducing below zero (422), paying back
 * what is not owed (422 — a claim for money is a reduction first), cancelling
 * twice (409), and a cancellation that leaves a repayment nobody owed (409).
 */
export function recordCorrection(db: Database.Database, id: number, input: CorrectionInput): void {
  requireApproved(db, id, msg('only an approved grant can be corrected'));
  const refuse = (field: string, message: string): never => {
    throw new DomainError(422, 'Validation failed', [{ field, message }]);
  };
  db.transaction(() => {
    const before = awardState(awardSums(db, id));
    let amount = input.amountCents ?? 0;
    let disbursementId: number | null = null;
    let correctionId: number | null = null;

    if (input.kind === 'reduction') {
      if (amount > (before.granted ?? 0)) refuse('amount_cents', `Only ${fmtEur(before.granted ?? 0)} are granted`);
    } else if (input.kind === 'repayment') {
      if (amount > before.repayable) {
        refuse('amount_cents', `Only ${fmtEur(before.repayable)} are owed back — record what the grant was reduced by first`);
      }
    } else if (input.kind === 'tranche_cancelled') {
      const tranche = tranchesOf(db, id).find((t) => t.id === input.trancheId);
      if (!tranche) throw new DomainError(404, 'Tranche not found');
      if (tranche.cancelled) throw new DomainError(409, 'This tranche is cancelled already');
      disbursementId = tranche.id;
      amount = tranche.amount_cents;
    } else {
      const wrong = correctionsOf(db, id).find((c) => c.id === input.correctionId && c.kind !== 'cancelled');
      if (!wrong) throw new DomainError(404, 'Correction not found');
      if (wrong.cancelled) throw new DomainError(409, 'This correction is taken back already');
      correctionId = wrong.id;
      amount = wrong.amount_cents;
    }

    db.prepare(
      `INSERT INTO award_corrections (application_id, kind, amount_cents, disbursement_id, correction_id, effective_on, reason, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.kind, amount, disbursementId, correctionId, input.effectiveOn, input.reason, input.actor, input.at ?? nowIso());

    const sums = awardSums(db, id);
    const after = awardState(sums);
    if (sums.repaid_cents > 0 && (after.remaining ?? 0) > 0) {
      throw new DomainError(409, `${fmtEur(sums.repaid_cents)} were paid back, which would then not have been owed — take the repayment back first`);
    }
    // Taking a cancelled tranche or a reduction back can meet a tranche booked in its place.
    if (input.kind === 'cancelled' && disbursementOf(db, correctionId) !== null && after.repayable > before.repayable) {
      throw new DomainError(409, 'With this tranche back, more was received than is granted — cancel the one booked in its place first');
    }
  })();
}

function disbursementOf(db: Database.Database, correctionId: number | null): number | null {
  const row = db.prepare('SELECT disbursement_id FROM award_corrections WHERE id = ?').get(correctionId) as { disbursement_id: number | null } | undefined;
  return row?.disbursement_id ?? null;
}

// ── Reporting obligations ──────────────────────────────────────────────
export interface ObligationInput {
  title: string;
  dueDate: string;
  at?: string;
}

/** Add a post-award reporting obligation. Only on approved applications (else 409). */
export function addObligation(db: Database.Database, id: number, input: ObligationInput): number {
  requireApproved(db, id, msg('reporting obligations attach to approved applications only'));
  const info = db
    .prepare('INSERT INTO obligations (application_id, title, due_date, created_at) VALUES (?, ?, ?, ?)')
    .run(id, input.title, input.dueDate, input.at ?? nowIso());
  return Number(info.lastInsertRowid);
}

/**
 * Toggle an obligation between done and not-done. Marking it done records
 * the moment (done_at); un-marking clears it. Returns the owning
 * application id so the caller can re-render its detail.
 */
export function toggleObligation(db: Database.Database, obligationId: number, at?: string): number {
  const row = requireRow(
    db.prepare('SELECT * FROM obligations WHERE id = ?').get(obligationId) as ObligationStoredRow | undefined,
    msg('Reporting obligation'),
  );
  if (row.done === 1) {
    db.prepare('UPDATE obligations SET done = 0, done_at = NULL WHERE id = ?').run(obligationId);
  } else {
    db.prepare('UPDATE obligations SET done = 1, done_at = ? WHERE id = ?').run(at ?? nowIso(), obligationId);
  }
  return row.application_id;
}

// ── Deadlines dashboard + portfolio (all derived) ──────────────────────
export function dashboard(db: Database.Database, nowMs: number): Dashboard {
  // (a) Application deadlines of programs that are still open.
  const programRows = db
    .prepare(
      `SELECT id, name, funding_body, application_deadline
       FROM programs
       WHERE status = 'open' AND application_deadline IS NOT NULL`,
    )
    .all() as { id: number; name: string; funding_body: string; application_deadline: string }[];
  const programDeadlines: ProgramDeadlineItem[] = programRows
    .map((p) => ({
      kind: 'program' as const,
      program_id: p.id,
      program_name: p.name,
      funding_body: p.funding_body,
      due_date: p.application_deadline,
      state: deadlineState(p.application_deadline, nowMs),
    }))
    .sort((a, b) => a.due_date.localeCompare(b.due_date));

  // (b) Outstanding (not-done) reporting obligations across all applications.
  const obligationRows = db
    .prepare(
      `SELECT o.id, o.application_id, o.title, o.due_date, a.ref, a.title AS app_title, p.name AS program_name
       FROM obligations o
       JOIN applications a ON a.id = o.application_id
       JOIN programs p ON p.id = a.program_id
       WHERE o.done = 0`,
    )
    .all() as {
    id: number;
    application_id: number;
    title: string;
    due_date: string;
    ref: string;
    app_title: string;
    program_name: string;
  }[];
  const obligationDeadlines: ObligationDeadlineItem[] = obligationRows
    .map((o) => ({
      kind: 'obligation' as const,
      obligation_id: o.id,
      application_id: o.application_id,
      application_ref: o.ref,
      application_title: o.app_title,
      program_name: o.program_name,
      title: o.title,
      due_date: o.due_date,
      state: deadlineState(o.due_date, nowMs),
    }))
    .sort((a, b) => a.due_date.localeCompare(b.due_date));

  const totals = { overdue: 0, at_risk: 0, upcoming: 0 };
  for (const item of [...programDeadlines, ...obligationDeadlines]) totals[item.state] += 1;

  return {
    program_deadlines: programDeadlines,
    obligation_deadlines: obligationDeadlines,
    totals,
    portfolio: portfolioTotals(db),
  };
}

/** Portfolio money, derived across every application. */
export function portfolioTotals(db: Database.Database): PortfolioTotals {
  const counts = Object.fromEntries(APPLICATION_STATUSES.map((s) => [s, 0])) as Record<ApplicationStatus, number>;

  const rows = listApplications(db);
  const totals = { requested_cents: 0, approved_cents: 0, disbursed_cents: 0, remaining_cents: 0, repayable_cents: 0 };
  for (const r of rows) {
    counts[r.status] += 1;
    totals.requested_cents += r.requested_amount_cents;
    totals.approved_cents += r.granted_cents ?? 0;
    totals.disbursed_cents += r.disbursed_cents;
    totals.remaining_cents += r.remaining_cents ?? 0;
    totals.repayable_cents += r.repayable_cents;
  }

  const programCount = (db.prepare('SELECT COUNT(*) AS n FROM programs').get() as { n: number }).n;
  const applicationCount = rows.length;

  return {
    ...totals,
    program_count: programCount,
    application_count: applicationCount,
    counts_by_status: counts,
  };
}

export { AT_RISK_DAYS, INITIAL_STATUS };
