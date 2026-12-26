import type Database from 'better-sqlite3';
import { businessDate } from './business-date.js';
import { computeTotalCents, lineNetCents } from '../shared/money.js';
import { msg } from '../shared/i18n.js';
import type {
  Approval,
  PoDetail,
  PoLine,
  PoRow,
  PoStatus,
  PoStoredStatus,
  Submission,
  Supplier,
  GoodsReceipt,
  ReceiptStatus,
} from '../shared/types.js';
import { requiredTiers, tierLabel } from './approval-config.js';
import type { Page, PageResult } from './paging.js';

/** A LIKE pattern that matches the term literally — see the ESCAPE clauses below. */
export function likeTerm(term: string): string {
  return `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

/** Error with an HTTP status and optional per-field details. */
export class DomainError extends Error {
  status: number;
  details: { field: string; message: string }[];

  constructor(status: number, message: string, details: { field: string; message: string }[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The states as an answer names them ("status: draft"); the reader's language has its own words. */
export const STATUS_WORDS = [msg('draft'), msg('submitted'), msg('approved'), msg('ordered'), msg('closed'), msg('quoted'), msg('awarded')];

export function requireRow<T>(row: T | undefined, what: string): T {
  if (row === undefined) throw new DomainError(404, `${what} not found`);
  return row;
}

export function getSupplier(db: Database.Database, id: number): Supplier {
  return requireRow(
    db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id) as Supplier | undefined,
    msg('Supplier'),
  );
}

interface PoStoredRow {
  id: number;
  number: string;
  supplier_id: number;
  rfq_id: number | null;
  status: PoStoredStatus;
  submission_no: number;
  note: string | null;
  ordered_at: string | null;
  closed_at: string | null;
  created_at: string;
}

function getPo(db: Database.Database, id: number): PoStoredRow {
  return requireRow(
    db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(id) as PoStoredRow | undefined,
    msg('Purchase order'),
  );
}

export function poLines(db: Database.Database, poId: number): PoLine[] {
  const rows = db
    .prepare('SELECT * FROM po_lines WHERE po_id = ? ORDER BY position, id')
    .all(poId) as Omit<PoLine, 'net_cents' | 'received_quantity'>[];
  const received = receivedByLine(db, poId);
  return rows.map((row) => ({ ...row, net_cents: lineNetCents(row), received_quantity: received.get(row.id) ?? 0 }));
}

interface SubmissionStoredRow {
  submission_no: number;
  total_cents: number;
  required_tiers: string;
  created_at: string;
}

function submissionsOf(db: Database.Database, po: PoStoredRow): Submission[] {
  const rows = db
    .prepare(
      'SELECT submission_no, total_cents, required_tiers, created_at FROM po_submissions WHERE po_id = ? ORDER BY submission_no',
    )
    .all(po.id) as SubmissionStoredRow[];
  return rows.map((row) => ({
    submission_no: row.submission_no,
    total_cents: row.total_cents,
    required_tiers: JSON.parse(row.required_tiers) as number[],
    created_at: row.created_at,
    active: row.submission_no === po.submission_no && po.status !== 'draft',
  }));
}

/**
 * The frozen tier list of the CURRENT, active submission — [] while the
 * PO sits in draft (a draft has no active submission, even if it has
 * been submitted and rejected before).
 */
function activeRequiredTiers(db: Database.Database, po: PoStoredRow): number[] {
  if (po.status === 'draft') return [];
  const row = db
    .prepare('SELECT required_tiers FROM po_submissions WHERE po_id = ? AND submission_no = ?')
    .get(po.id, po.submission_no) as { required_tiers: string } | undefined;
  return row ? (JSON.parse(row.required_tiers) as number[]) : [];
}

interface ApprovalStoredRow {
  id: number;
  po_id: number;
  submission_no: number;
  tier: number;
  decision: 'approved' | 'rejected';
  approver: string;
  note: string | null;
  created_at: string;
}

function approvalHistory(db: Database.Database, po: PoStoredRow): Approval[] {
  const rows = db
    .prepare('SELECT * FROM approvals WHERE po_id = ? ORDER BY id')
    .all(po.id) as ApprovalStoredRow[];
  return rows.map((row) => ({
    ...row,
    tier_label: tierLabel(row.tier),
    // Derived, never stored: a row is void once its submission is no
    // longer the active one — either superseded by a re-submit or
    // orphaned because the PO went back to draft (rejection/withdrawal).
    voided: !(row.submission_no === po.submission_no && po.status !== 'draft'),
  }));
}

/** Tiers holding an ACTIVE approval (current submission, PO not in draft). */
function approvedTiers(db: Database.Database, po: PoStoredRow): number[] {
  if (po.status === 'draft') return [];
  const rows = db
    .prepare(
      "SELECT DISTINCT tier FROM approvals WHERE po_id = ? AND submission_no = ? AND decision = 'approved' ORDER BY tier",
    )
    .all(po.id, po.submission_no) as { tier: number }[];
  return rows.map((r) => r.tier);
}

/** Derived lifecycle status: "approved" = submitted with every frozen tier approved. */
function derivedStatus(po: PoStoredRow, required: number[], approved: number[]): PoStatus {
  if (po.status === 'submitted' && required.every((t) => approved.includes(t))) return 'approved';
  return po.status;
}

/**
 * List rows for many POs with a fixed number of queries — tiers, approvals
 * and line totals are loaded for all of them at once, not four per PO.
 */
function toRows(db: Database.Database, pos: (PoStoredRow & { supplier_name: string })[]): PoRow[] {
  if (pos.length === 0) return [];
  const ids = pos.map((p) => p.id);
  const marks = ids.map(() => '?').join(', ');
  const submissions = db
    .prepare(`SELECT po_id, submission_no, required_tiers FROM po_submissions WHERE po_id IN (${marks})`)
    .all(...ids) as { po_id: number; submission_no: number; required_tiers: string }[];
  const approvals = db
    .prepare(`SELECT DISTINCT po_id, submission_no, tier FROM approvals WHERE po_id IN (${marks}) AND decision = 'approved' ORDER BY tier`)
    .all(...ids) as { po_id: number; submission_no: number; tier: number }[];
  const lines = db
    .prepare(`SELECT po_id, quantity, unit_price_cents FROM po_lines WHERE po_id IN (${marks})`)
    .all(...ids) as { po_id: number; quantity: number; unit_price_cents: number }[];
  const linesOf = new Map<number, typeof lines>();
  for (const l of lines) linesOf.set(l.po_id, [...(linesOf.get(l.po_id) ?? []), l]);
  return pos.map((po) => {
    // The same rules as activeRequiredTiers / approvedTiers: a draft has no
    // active submission, and only the current submission's approvals count.
    const active = po.status === 'draft' ? undefined : submissions.find((s) => s.po_id === po.id && s.submission_no === po.submission_no);
    const required = active ? (JSON.parse(active.required_tiers) as number[]) : [];
    const approved =
      po.status === 'draft' ? [] : approvals.filter((a) => a.po_id === po.id && a.submission_no === po.submission_no).map((a) => a.tier);
    return {
      id: po.id,
      number: po.number,
      supplier_id: po.supplier_id,
      supplier_name: po.supplier_name,
      rfq_id: po.rfq_id,
      status: derivedStatus(po, required, approved),
      total_cents: computeTotalCents(linesOf.get(po.id) ?? []),
      required_tiers: required,
      approved_tiers: approved,
      created_at: po.created_at,
      ordered_at: po.ordered_at,
    };
  });
}

function toRow(db: Database.Database, po: PoStoredRow): PoRow {
  return toRows(db, [{ ...po, supplier_name: getSupplier(db, po.supplier_id).name }])[0]!;
}

export interface PoListOptions {
  status?: PoStatus;
  search?: string;
}

/**
 * `derivedStatus` in SQL, so the status filter runs before LIMIT: a
 * submitted PO is "approved" when no tier frozen in its current submission
 * lacks an approval in that submission.
 */
const PO_STATUS_SQL = `CASE WHEN p.status = 'submitted' AND NOT EXISTS (
    SELECT 1 FROM po_submissions ps, json_each(ps.required_tiers) t
     WHERE ps.po_id = p.id AND ps.submission_no = p.submission_no
       AND NOT EXISTS (SELECT 1 FROM approvals a
                        WHERE a.po_id = p.id AND a.submission_no = p.submission_no
                          AND a.decision = 'approved' AND a.tier = t.value))
  THEN 'approved' ELSE p.status END`;

function poQuery(opts: PoListOptions): { sql: string; params: unknown[] } {
  const search = opts.search?.trim();
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (search) {
    clauses.push("(p.number LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\')");
    params.push(likeTerm(search), likeTerm(search));
  }
  if (opts.status) {
    clauses.push(`${PO_STATUS_SQL} = ?`);
    params.push(opts.status);
  }
  return {
    sql: `SELECT p.*, s.name AS supplier_name FROM purchase_orders p JOIN suppliers s ON s.id = p.supplier_id
          ${clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''}`,
    params,
  };
}

/** Every matching PO — for the summary, which needs them all. */
export function listPos(db: Database.Database, opts: PoListOptions = {}): PoRow[] {
  const { sql, params } = poQuery(opts);
  return toRows(db, db.prepare(`${sql} ORDER BY p.number DESC, p.id DESC`).all(...params) as (PoStoredRow & { supplier_name: string })[]);
}

/** One page of the PO list, and how many match in all. */
export function listPosPage(db: Database.Database, opts: PoListOptions, page: Page): PageResult<PoRow> {
  const { sql, params } = poQuery(opts);
  const rows = db
    .prepare(`${sql} ORDER BY p.number DESC, p.id DESC LIMIT ? OFFSET ?`)
    .all(...params, page.limit, page.offset) as (PoStoredRow & { supplier_name: string })[];
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM (${sql})`).get(...params) as { total: number };
  return { rows: toRows(db, rows), total };
}

export function poDetail(db: Database.Database, id: number): PoDetail {
  const po = getPo(db, id);
  const row = toRow(db, po);
  const pending = row.required_tiers.filter((t) => !row.approved_tiers.includes(t));
  const detail = {
    ...row,
    note: po.note,
    closed_at: po.closed_at,
    submission_no: po.submission_no,
    next_tier: po.status === 'submitted' && pending.length > 0 ? pending[0]! : null,
    lines: poLines(db, id),
    submissions: submissionsOf(db, po),
    approvals: approvalHistory(db, po),
  };
  return { ...detail, ...receivingSummary(db, detail) };
}

export interface PoLineInput {
  description: string;
  quantity: number;
  unit: string;
  unitPriceCents: number;
  /** The MOD-03 article number, when the line is stock. */
  sku?: string | null;
}

export interface PoInput {
  supplierId: number;
  note: string | null;
  lines: PoLineInput[];
  rfqId?: number | null;
  createdAt?: string;
}

function writeLines(db: Database.Database, poId: number, lines: PoLineInput[]): void {
  const insert = db.prepare(
    `INSERT INTO po_lines (po_id, position, description, quantity, unit, unit_price_cents, sku)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((line, i) => {
    insert.run(poId, i + 1, line.description, line.quantity, line.unit, line.unitPriceCents, line.sku ?? null);
  });
}

/**
 * Create a draft PO. The number (PO-<year>-<seq>) is assigned here, from
 * a per-year counter, in the same transaction as the insert — POs keep
 * their number through every submit/reject cycle.
 */
export function createPo(db: Database.Database, input: PoInput): number {
  getSupplier(db, input.supplierId);
  const createdAt = input.createdAt ?? nowIso();
  // The year of the business date: on New Year's night UTC is still in the old one.
  const year = Number(businessDate(new Date(createdAt)).slice(0, 4));
  return db.transaction(() => {
    const counter = db
      .prepare(
        `INSERT INTO po_counters (year, last_seq) VALUES (?, 1)
         ON CONFLICT (year) DO UPDATE SET last_seq = last_seq + 1
         RETURNING last_seq`,
      )
      .get(year) as { last_seq: number };
    const number = `PO-${year}-${String(counter.last_seq).padStart(4, '0')}`;
    const info = db
      .prepare(
        `INSERT INTO purchase_orders (number, supplier_id, rfq_id, status, note, created_at)
         VALUES (?, ?, ?, 'draft', ?, ?)`,
      )
      .run(number, input.supplierId, input.rfqId ?? null, input.note, createdAt);
    const poId = Number(info.lastInsertRowid);
    writeLines(db, poId, input.lines);
    return poId;
  })();
}

/**
 * Replace a draft's supplier, note and lines. THE 409 rule: a PO that
 * has been submitted (or is further along) is frozen — its lines are
 * exactly what the approvers saw. Send it back to draft first (which
 * voids the approvals), then edit.
 */
export function updatePo(db: Database.Database, id: number, input: PoInput): void {
  const po = getPo(db, id);
  if (po.status !== 'draft') {
    throw new DomainError(
      409,
      `${po.number} is ${po.status} and frozen — return it to draft first (this voids all approvals)`,
    );
  }
  getSupplier(db, input.supplierId);
  db.transaction(() => {
    db.prepare('UPDATE purchase_orders SET supplier_id = ?, note = ? WHERE id = ?').run(
      input.supplierId,
      input.note,
      id,
    );
    db.prepare('DELETE FROM po_lines WHERE po_id = ?').run(id);
    writeLines(db, id, input.lines);
  })();
}

/** Never-submitted drafts can be deleted; anything with history cannot. */
export function deletePo(db: Database.Database, id: number): void {
  const po = getPo(db, id);
  if (po.status !== 'draft' || po.submission_no > 0) {
    throw new DomainError(
      409,
      `${po.number} has approval history and cannot be deleted — history is append-only`,
    );
  }
  const awarded = db
    .prepare('SELECT id FROM rfqs WHERE awarded_po_id = ?')
    .get(id) as { id: number } | undefined;
  if (awarded) {
    throw new DomainError(409, `${po.number} was created by awarding RFQ #${awarded.id} and cannot be deleted`);
  }
  db.prepare('DELETE FROM purchase_orders WHERE id = ?').run(id);
}

/**
 * Submit a draft for approval — the moment the workflow is frozen. The
 * required tiers are computed FROM THE TOTAL via the one config file
 * and written into an immutable po_submissions snapshot together with
 * that total; later edits to the config never touch already-submitted
 * POs.
 */
export function submitPo(db: Database.Database, id: number, at?: string, actor?: string): void {
  const po = getPo(db, id);
  if (po.status !== 'draft') {
    throw new DomainError(409, `Only drafts can be submitted (status: ${po.status})`);
  }
  const lines = poLines(db, id);
  if (lines.length === 0) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'lines', message: 'A purchase order needs at least one line before it can be submitted' },
    ]);
  }
  const total = computeTotalCents(lines);
  const tiers = requiredTiers(total);
  db.transaction(() => {
    const next = po.submission_no + 1;
    db.prepare(
      `INSERT INTO po_submissions (po_id, submission_no, total_cents, required_tiers, created_at, submitted_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, next, total, JSON.stringify(tiers), at ?? nowIso(), actor ?? null);
    db.prepare("UPDATE purchase_orders SET status = 'submitted', submission_no = ? WHERE id = ?").run(
      next,
      id,
    );
  })();
}

/**
 * Withdraw a submitted PO back to draft. Nothing is deleted: the
 * current submission simply stops being active, so its approvals become
 * void by derivation while every history row survives.
 */
export function returnToDraft(db: Database.Database, id: number): void {
  const po = getPo(db, id);
  if (po.status !== 'submitted') {
    throw new DomainError(409, `Only submitted POs can be returned to draft (status: ${po.status})`);
  }
  db.prepare("UPDATE purchase_orders SET status = 'draft' WHERE id = ?").run(id);
}

export interface DecisionInput {
  tier: number;
  /** Who decides — the signed-in person (`actorOf`), never a typed name. */
  approver: string;
  note: string | null;
  at?: string;
  /**
   * Four eyes: refuse the submitter approving their own PO and one person
   * approving two tiers of one submission. Off only for the standalone local
   * admin — a single shared login every operator uses, where the rule would
   * compare the account with itself and leave no PO above tier 1 approvable.
   */
  separationOfDuties?: boolean;
}

const samePerson = (a: string | null | undefined, b: string): boolean =>
  (a ?? '').trim().toLowerCase() === b.trim().toLowerCase();

/** The four-eyes rule for an approval (see DecisionInput.separationOfDuties). */
function assertSeparateApprover(db: Database.Database, po: PoStoredRow, approver: string): void {
  const sub = db
    .prepare('SELECT submitted_by FROM po_submissions WHERE po_id = ? AND submission_no = ?')
    .get(po.id, po.submission_no) as { submitted_by: string | null } | undefined;
  if (samePerson(sub?.submitted_by, approver)) {
    throw new DomainError(409, `${po.number} was submitted by ${approver} — nobody approves their own purchase order`);
  }
  const earlier = db
    .prepare("SELECT tier, approver FROM approvals WHERE po_id = ? AND submission_no = ? AND decision = 'approved'")
    .all(po.id, po.submission_no) as { tier: number; approver: string }[];
  const own = earlier.find((a) => samePerson(a.approver, approver));
  if (own) {
    throw new DomainError(409, `${approver} already approved tier ${own.tier} of ${po.number} — each tier needs a different person`);
  }
}

/**
 * Record a tier approval. Strictly in tier order: every required tier
 * below this one must already hold an active approval, otherwise 422.
 * Approving a tier the total does not require is 422; approving the
 * same tier twice is 409, and so (four eyes) is the submitter approving or
 * one person approving a second tier. Rows are appended, never mutated.
 */
export function approvePo(db: Database.Database, id: number, input: DecisionInput): void {
  const po = getPo(db, id);
  if (po.status !== 'submitted') {
    throw new DomainError(409, `Only submitted POs can be approved (status: ${po.status})`);
  }
  db.transaction(() => {
    const required = activeRequiredTiers(db, po);
    if (!required.includes(input.tier)) {
      throw new DomainError(422, 'Validation failed', [
        {
          field: 'tier',
          message: `Tier ${input.tier} is not required for this PO (required: ${required.join(', ')})`,
        },
      ]);
    }
    const approved = approvedTiers(db, po);
    if (approved.includes(input.tier)) {
      throw new DomainError(409, `Tier ${input.tier} has already approved ${po.number}`);
    }
    const pendingBelow = required.filter((t) => t < input.tier && !approved.includes(t));
    if (pendingBelow.length > 0) {
      const below = pendingBelow[0]!;
      const label = tierLabel(below);
      throw new DomainError(422, 'Validation failed', [
        {
          field: 'tier',
          message: `Approvals must happen in tier order — tier ${below} (${label}) has not approved yet`,
        },
      ]);
    }
    if (input.separationOfDuties !== false) assertSeparateApprover(db, po, input.approver);
    db.prepare(
      `INSERT INTO approvals (po_id, submission_no, tier, decision, approver, note, created_at)
       VALUES (?, ?, ?, 'approved', ?, ?, ?)`,
    ).run(id, po.submission_no, input.tier, input.approver, input.note, input.at ?? nowIso());
  })();
}

/**
 * Reject at a tier: appends a rejection row and returns the PO to
 * draft, which voids every approval of this submission by derivation —
 * the rows themselves are retained forever (append-only). Any required
 * tier that has not already approved may reject; approvals so far are
 * lost either way. Rejecting is not held to four eyes: stopping a PO —
 * even one's own — only ever sends it back to draft.
 */
export function rejectPo(db: Database.Database, id: number, input: DecisionInput): void {
  const po = getPo(db, id);
  if (po.status !== 'submitted') {
    throw new DomainError(409, `Only submitted POs can be rejected (status: ${po.status})`);
  }
  db.transaction(() => {
    const required = activeRequiredTiers(db, po);
    if (!required.includes(input.tier)) {
      throw new DomainError(422, 'Validation failed', [
        {
          field: 'tier',
          message: `Tier ${input.tier} is not required for this PO (required: ${required.join(', ')})`,
        },
      ]);
    }
    if (approvedTiers(db, po).includes(input.tier)) {
      throw new DomainError(409, `Tier ${input.tier} has already approved ${po.number} and cannot also reject it`);
    }
    db.prepare(
      `INSERT INTO approvals (po_id, submission_no, tier, decision, approver, note, created_at)
       VALUES (?, ?, ?, 'rejected', ?, ?, ?)`,
    ).run(id, po.submission_no, input.tier, input.approver, input.note, input.at ?? nowIso());
    db.prepare("UPDATE purchase_orders SET status = 'draft' WHERE id = ?").run(id);
  })();
}

/** Only a FULLY approved PO may become ordered — anything pending is 422. */
export function markOrdered(db: Database.Database, id: number, at?: string): void {
  const po = getPo(db, id);
  if (po.status !== 'submitted') {
    throw new DomainError(409, `Only submitted POs can be marked ordered (status: ${po.status})`);
  }
  db.transaction(() => {
    const required = activeRequiredTiers(db, po);
    const approved = approvedTiers(db, po);
    const pending = required.filter((t) => !approved.includes(t));
    if (pending.length > 0) {
      throw new DomainError(422, 'Validation failed', [
        {
          field: 'status',
          message: pending.length === 1 ? `Not fully approved — tier ${pending[0]} still pending` : `Not fully approved — tiers ${pending.join(', ')} still pending`,
        },
      ]);
    }
    db.prepare("UPDATE purchase_orders SET status = 'ordered', ordered_at = ? WHERE id = ?").run(
      at ?? nowIso(),
      id,
    );
  })();
}

export function closePo(db: Database.Database, id: number, at?: string): void {
  const po = getPo(db, id);
  if (po.status !== 'ordered') {
    throw new DomainError(409, `Only ordered POs can be closed (status: ${po.status})`);
  }
  db.prepare("UPDATE purchase_orders SET status = 'closed', closed_at = ? WHERE id = ?").run(
    at ?? nowIso(),
    id,
  );
}

// ── Receiving (written in server/receiving.ts) ───────────────────────

/** What has arrived per PO line, from the receipts. */
export function receivedByLine(db: Database.Database, poId: number): Map<number, number> {
  const rows = db
    .prepare(
      `SELECT l.po_line_id, SUM(l.quantity) AS q FROM goods_receipt_lines l JOIN goods_receipts r ON r.id = l.receipt_id
        WHERE r.po_id = ? GROUP BY l.po_line_id`,
    )
    .all(poId) as { po_line_id: number; q: number }[];
  // Quantities are REAL; keep three decimals so 0.1 + 0.2 compares as 0.3.
  return new Map(rows.map((r) => [r.po_line_id, Math.round(r.q * 1000) / 1000]));
}

export function receiptsOf(db: Database.Database, poId: number): GoodsReceipt[] {
  const receipts = db.prepare('SELECT * FROM goods_receipts WHERE po_id = ? ORDER BY id').all(poId) as Omit<GoodsReceipt, 'lines'>[];
  const lines = db.prepare(
    `SELECT l.po_line_id, p.position, p.description, p.sku, l.quantity
       FROM goods_receipt_lines l JOIN po_lines p ON p.id = l.po_line_id WHERE l.receipt_id = ? ORDER BY p.position`,
  );
  return receipts.map((r) => ({ ...r, lines: lines.all(r.id) as GoodsReceipt['lines'] }));
}

/** The receiving figures a PO detail carries. */
function receivingSummary(db: Database.Database, detail: Omit<PoDetail, 'receipts' | 'received_cents' | 'receipt_status'>) {
  const received = detail.lines.reduce((sum, l) => sum + lineNetCents({ quantity: l.received_quantity, unit_price_cents: l.unit_price_cents }), 0);
  const status: ReceiptStatus = detail.lines.every((l) => l.received_quantity === 0)
    ? 'none'
    : detail.lines.every((l) => l.received_quantity >= l.quantity)
      ? 'complete'
      : 'partial';
  return { receipts: receiptsOf(db, detail.id), received_cents: received, receipt_status: status };
}

/**
 * Set a line's MOD-03 article number after the PO is frozen. It changes no
 * amount the approvers saw — only where received goods are booked — so it
 * stays open until the PO is closed.
 */
export function setLineSku(db: Database.Database, poId: number, lineId: number, sku: string | null): void {
  const po = getPo(db, poId);
  if (po.status === 'closed') throw new DomainError(409, 'This PO is closed');
  const line = db.prepare('SELECT id FROM po_lines WHERE id = ? AND po_id = ?').get(lineId, poId);
  requireRow(line, msg('PO line'));
  db.prepare('UPDATE po_lines SET sku = ? WHERE id = ?').run(sku, lineId);
}
