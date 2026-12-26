import { msg } from '../shared/i18n.js';
import { isCalendarDay } from './request-errors.js';
import { randomBytes } from 'node:crypto';
import { documentsOfBills } from './bill-documents.js';
import { incomingOfBills } from './incoming-documents.js';
import type Database from 'better-sqlite3';
import type {
  BankChangeHold,
  BillLine,
  Bill,
  BillRow,
  BillStatus,
  Creditor,
  CreditorHistoryEntry,
  CreditorHistoryEvent,
  CreditorRow,
  PaymentConfig,
  PaymentRunDetail,
  PaymentRunItem,
  PaymentRunRow,
  RunStatus,
} from '../shared/types.js';
import {
  buildPain001,
  needsDebtorAddress,
  type DebtorAddress,
  formatIban,
  ibanProblem,
  isValidBic,
  MAX_END_TO_END_ID,
  MAX_NAME,
  MAX_REMITTANCE,
  normalizeBic,
  normalizeIban,
  PAIN_VERSION,
  type PainVersion,
  PLACEHOLDER_BIC,
  PLACEHOLDER_IBAN,
  sepaText,
  validateSepaInstruction,
  type AustrianPurpose,
  type SepaInstruction,
} from '../shared/sepa.js';
import { COUNTRY_RE, countryOfVatId, resolveAddress } from '../shared/address.js';
import { buildEactRemittance } from '../shared/eact.js';
import { finanzamtFor } from '../shared/finanzamt.js';
import { addDays, DomainError, likeTerm, nowIso, todayIso } from './invoices.js';
import type { SellerConfig } from './config.js';
import { billMatches } from './bill-match.js';
import type { Page, PageResult } from './paging.js';

/**
 * PAYABLES — the bills we owe, and the bank file that pays them.
 *
 * The other half of MOD-04. Invoices are money coming in; a bill is money
 * going out, and the module's job with one is the mirror of its job with the
 * other: record the fact, keep the derived state derived, and produce the one
 * document the outside world needs. For an invoice that document is a PDF for
 * the customer; for a bill it is a **pain.001 SEPA credit transfer file** the
 * operator uploads in their online banking (`shared/sepa.ts`).
 *
 * Three rules, and the tests prove each of them:
 *
 * 1. **A bill can be paid once.** A bill enters at most one live payment run
 *    — checked here, and made impossible by a partial unique index in
 *    `db.ts`. Everything else about payables is recoverable; paying a
 *    supplier twice is the one mistake that costs real money and takes weeks
 *    to get back.
 * 2. **A produced file never changes.** A run freezes the debtor account, the
 *    creditor name, IBAN, BIC, amount and remittance of every transfer at the
 *    moment it is created. Correcting a supplier's IBAN afterwards changes
 *    the next run, never the file the bank already holds — and re-downloading
 *    a run yields byte-identical XML, because the identifiers and the
 *    creation timestamp are stored, not regenerated.
 * 3. **Nothing is stored that can be derived.** A bill's status
 *    (open / scheduled / paid / cancelled) and a run's status
 *    (created / executed / discarded) are computed at read time from the
 *    facts — the timestamps and whether a live run item exists — exactly as
 *    an invoice's "paid" is. There is no status column to drift.
 *
 * The module stops at the file. It holds no bank credentials, opens no EBICS
 * connection, and signs nothing: the operator uploads the file in the online
 * banking they already have, and their bank's own authorisation is what
 * releases the money. See the README for why that boundary is where it is.
 */

// ── Reading ───────────────────────────────────────────────────────────

interface CreditorCountRow extends Creditor {
  bill_count: number;
  open_cents: number | null;
}

export function listCreditors(db: Database.Database, search?: string): CreditorRow[] {
  const term = search?.trim();
  const rows = db
    .prepare(
      `SELECT c.*,
              COUNT(b.id)                                       AS bill_count,
              SUM(CASE WHEN b.paid_at IS NULL AND b.cancelled_at IS NULL
                       THEN b.amount_cents ELSE 0 END)          AS open_cents
       FROM creditors c
       LEFT JOIN bills b ON b.creditor_id = c.id
       ${term ? "WHERE c.name LIKE ? ESCAPE '\\' OR c.iban LIKE ? ESCAPE '\\'" : ''}
       GROUP BY c.id
       ORDER BY c.name COLLATE NOCASE`,
    )
    .all(...(term ? [likeTerm(term), likeTerm(term.replace(/\s+/g, '').toUpperCase())] : [])) as CreditorCountRow[];
  return rows.map((row) => {
    const office = finanzamtFor(row.iban);
    return {
      ...row,
      open_cents: row.open_cents ?? 0,
      finanzamt: office === null ? null : { office: office.office, name: office.name },
      bank_hold: bankChangeHold(db, row.id),
    };
  });
}

export function getCreditor(db: Database.Database, id: number): Creditor {
  const row = db.prepare('SELECT * FROM creditors WHERE id = ?').get(id) as Creditor | undefined;
  if (row === undefined) throw new DomainError(404, 'Creditor not found');
  return row;
}

interface BillJoinRow extends Bill {
  creditor_name: string;
  creditor_iban: string;
  creditor_bic: string | null;
  payment_run_id: number | null;
}

/** The label, from the facts. Order matters: cancelled and paid win over a run. */
function billStatus(bill: { paid_at: string | null; cancelled_at: string | null }, runId: number | null): BillStatus {
  if (bill.cancelled_at !== null) return 'cancelled';
  if (bill.paid_at !== null) return 'paid';
  return runId === null ? 'open' : 'scheduled';
}

/** What the file will say as the payment purpose. */
export function paymentReference(bill: { remittance: string | null; reference: string }): string {
  const text = bill.remittance !== null && bill.remittance.trim() !== '' ? bill.remittance : bill.reference;
  return text.trim();
}

/** Rows with their lines, documents and match state, bulk-loaded for all of them at once. */
function toBillRows(db: Database.Database, rows: BillJoinRow[], today: string): BillRow[] {
  const linesByBill = new Map<number, BillLine[]>();
  if (rows.length > 0) {
    const all = db
      .prepare(
        `SELECT bill_id, position, description, item_id, quantity, unit_code, unit_price_cents, net_cents, vat_rate
         FROM bill_lines WHERE bill_id IN (${rows.map(() => '?').join(', ')}) ORDER BY bill_id, position`,
      )
      .all(...rows.map((r) => r.id)) as (BillLine & { bill_id: number })[];
    for (const { bill_id, ...line } of all) {
      const list = linesByBill.get(bill_id) ?? [];
      list.push(line);
      linesByBill.set(bill_id, list);
    }
  }
  const matches = billMatches(db, rows);
  const documents = documentsOfBills(db, rows.map((r) => r.id));
  const incoming = incomingOfBills(db, rows.map((r) => r.id));
  return rows.map((row) => {
    const status = billStatus(row, row.payment_run_id);
    const lines = linesByBill.get(row.id) ?? [];
    return {
      ...row,
      status,
      overdue: status === 'open' && row.due_date < today,
      payment_reference: paymentReference(row),
      match: matches.get(row.id)!,
      lines,
      documents: documents.get(row.id) ?? [],
      incoming: incoming.get(row.id) ?? null,
      lines_net_cents: lines.length === 0 ? null : lines.reduce((sum, l) => sum + l.net_cents, 0),
    };
  });
}

const BILL_SELECT = `
  SELECT b.*,
         c.name AS creditor_name,
         c.iban AS creditor_iban,
         c.bic  AS creditor_bic,
         live.run_id AS payment_run_id
  FROM bills b
  JOIN creditors c ON c.id = b.creditor_id
  LEFT JOIN payment_run_items live ON live.bill_id = b.id AND live.active = 1
`;

export interface BillListOptions {
  search?: string;
  status?: BillStatus;
  overdueOnly?: boolean;
}

// `billStatus` in SQL, so the status and overdue filters run before LIMIT.
const BILL_STATUS_SQL = `CASE WHEN b.cancelled_at IS NOT NULL THEN 'cancelled'
                              WHEN b.paid_at IS NOT NULL THEN 'paid'
                              WHEN live.run_id IS NULL THEN 'open' ELSE 'scheduled' END`;

function billWhere(opts: BillListOptions, today: string): { where: string; params: unknown[] } {
  const search = opts.search?.trim();
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (search) {
    clauses.push("(b.reference LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')");
    params.push(likeTerm(search), likeTerm(search));
  }
  if (opts.status) {
    clauses.push(`${BILL_STATUS_SQL} = ?`);
    params.push(opts.status);
  }
  if (opts.overdueOnly) {
    clauses.push(`${BILL_STATUS_SQL} = 'open' AND b.due_date < ?`);
    params.push(today);
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/** Every matching bill — for the totals and the inbox, which need them all. */
export function listBills(
  db: Database.Database,
  opts: BillListOptions = {},
  today = todayIso(),
): BillRow[] {
  const { where, params } = billWhere(opts, today);
  const rows = db.prepare(`${BILL_SELECT} ${where} ORDER BY b.due_date, b.id DESC`).all(...params) as BillJoinRow[];
  return toBillRows(db, rows, today);
}

/** One page of the bills screen, and how many bills match in all. */
export function listBillsPage(
  db: Database.Database,
  opts: BillListOptions,
  page: Page,
  today = todayIso(),
): PageResult<BillRow> {
  const { where, params } = billWhere(opts, today);
  const rows = db
    .prepare(`${BILL_SELECT} ${where} ORDER BY b.due_date, b.id DESC LIMIT ? OFFSET ?`)
    .all(...params, page.limit, page.offset) as BillJoinRow[];
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM (${BILL_SELECT} ${where})`).get(...params) as { total: number };
  return { rows: toBillRows(db, rows, today), total };
}

export function getBill(db: Database.Database, id: number, today = todayIso()): BillRow {
  const row = db.prepare(`${BILL_SELECT} WHERE b.id = ?`).get(id) as BillJoinRow | undefined;
  if (row === undefined) throw new DomainError(404, 'Bill not found');
  return toBillRows(db, [row], today)[0]!;
}

// ── Creditors ─────────────────────────────────────────────────────────

export interface CreditorInput {
  name: string;
  iban: string;
  bic: string | null;
  note: string | null;
}

/**
 * How long a creditor's new bank account keeps its bills out of payment runs
 * unless a second person confirms it.
 *
 * Payment redirection — "we have changed banks, please pay into…" — is the
 * fraud a payables screen exists to stop, whether the letter comes from
 * outside or the edit from inside. The money leaves on the next run and is
 * gone within a day; two weeks is long enough for the real supplier to chase
 * an invoice nobody paid, which is how such a change is usually discovered.
 * A second person who checked the change (by phone, on a number already on
 * file) lifts it at once.
 */
export const BANK_CHANGE_HOLD_DAYS = 14;

/** The fields whose history is kept, and the two that move money. */
const CREDITOR_FIELDS = ['name', 'iban', 'bic', 'note'] as const;
const BANK_FIELDS: readonly string[] = ['iban', 'bic'];

/**
 * Validate a creditor as strictly as the bank will, and normalize what it
 * stores. The IBAN check is the whole point of the function: it is the last
 * moment a typo is free.
 */
function checkCreditor(input: CreditorInput): CreditorInput {
  const details: { field: string; message: string }[] = [];
  const name = input.name.trim();
  if (name === '' || name.length > 160) {
    details.push({ field: 'name', message: 'Name is required (max 160 characters)' });
  } else if (sepaText(name, MAX_NAME) === '') {
    details.push({ field: 'name', message: 'Name must contain at least one character a bank file can carry' });
  }
  const iban = normalizeIban(input.iban ?? '');
  const problem = ibanProblem(iban);
  if (problem) details.push({ field: 'iban', message: problem });
  const bic = input.bic === null || input.bic.trim() === '' ? null : normalizeBic(input.bic);
  if (bic !== null && !isValidBic(bic)) {
    details.push({ field: 'bic', message: 'BIC must be 8 or 11 characters (e.g. GIBAATWWXXX)' });
  }
  if (details.length > 0) throw new DomainError(422, 'Validation failed', details);
  return { name, iban, bic, note: input.note };
}

/**
 * Append what changed to `creditor_history`, one row per field, in the
 * caller's transaction — so there is no stored creditor without the record of
 * who made it so.
 */
function recordCreditorHistory(
  db: Database.Database,
  creditorId: number,
  event: CreditorHistoryEvent,
  before: Partial<CreditorInput>,
  after: Partial<CreditorInput>,
  actor: string,
): string[] {
  const at = nowIso();
  const insert = db.prepare(
    `INSERT INTO creditor_history (creditor_id, event, field, old_value, new_value, actor, at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const changed: string[] = [];
  for (const field of CREDITOR_FIELDS) {
    if (!(field in after)) continue;
    const old = before[field] ?? null;
    const next = after[field] ?? null;
    if (old === next) continue;
    insert.run(creditorId, event, field, old, next, actor, at);
    changed.push(field);
  }
  return changed;
}

export function createCreditor(db: Database.Database, input: CreditorInput, actor: string): number {
  const value = checkCreditor(input);
  return db.transaction((): number => {
    const info = db
      .prepare('INSERT INTO creditors (name, iban, bic, note, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(value.name, value.iban, value.bic, value.note, nowIso());
    const id = Number(info.lastInsertRowid);
    recordCreditorHistory(db, id, 'created', {}, value, actor);
    return id;
  })();
}

/**
 * Change a creditor's name and note. The bank account is NOT changed here: an
 * `iban` or `bic` that differs from the stored one is refused, because that
 * change needs `manage` and a route of its own (`changeCreditorBankAccount`).
 * Sending the stored values back — what a form does — is fine.
 */
export function updateCreditor(
  db: Database.Database,
  id: number,
  input: { name: string; note: string | null; iban?: string; bic?: string | null },
  actor: string,
): string[] {
  const current = getCreditor(db, id);
  const value = checkCreditor({
    name: input.name,
    note: input.note,
    iban: input.iban ?? current.iban,
    bic: input.bic === undefined ? current.bic : input.bic,
  });
  const moved = BANK_FIELDS.filter((field) => value[field as 'iban' | 'bic'] !== current[field as 'iban' | 'bic']);
  if (moved.length > 0) {
    throw new DomainError(
      422,
      'The bank account is changed on its own, by someone who may manage payables',
      moved.map((field) => ({ field, message: `use PUT /api/creditors/${id}/bank-account to change the ${field.toUpperCase()}` })),
    );
  }
  return db.transaction((): string[] => {
    db.prepare('UPDATE creditors SET name = ?, note = ? WHERE id = ?').run(value.name, value.note, id);
    return recordCreditorHistory(db, id, 'changed', current, { name: value.name, note: value.note }, actor);
  })();
}

/**
 * Point a creditor's payments at another account — the change payment fraud
 * is made of. `server/access.ts` reserves the route for `manage`; here the
 * change is recorded, field by field, in the same transaction, and from then
 * on `bankChangeHold` keeps the creditor's bills out of payment runs until a
 * second person confirms or BANK_CHANGE_HOLD_DAYS pass.
 */
export function changeCreditorBankAccount(
  db: Database.Database,
  id: number,
  input: { iban: string; bic: string | null },
  actor: string,
): string[] {
  const current = getCreditor(db, id);
  const value = checkCreditor({ name: current.name, note: current.note, iban: input.iban, bic: input.bic });
  return db.transaction((): string[] => {
    db.prepare('UPDATE creditors SET iban = ?, bic = ? WHERE id = ?').run(value.iban, value.bic, id);
    return recordCreditorHistory(db, id, 'changed', current, { iban: value.iban, bic: value.bic }, actor);
  })();
}

/**
 * Whether the creditor's bank account changed recently enough, and without a
 * second person's confirmation, that its bills must not be paid yet. Derived
 * from the history at read time; nothing about the hold is stored.
 */
export function bankChangeHold(db: Database.Database, creditorId: number, today = todayIso()): BankChangeHold | null {
  const change = db
    .prepare(
      `SELECT id, actor, at FROM creditor_history
       WHERE creditor_id = ? AND event = 'changed' AND field IN ('iban', 'bic')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(creditorId) as { id: number; actor: string; at: string } | undefined;
  if (change === undefined) return null;
  const heldUntil = addDays(change.at.slice(0, 10), BANK_CHANGE_HOLD_DAYS);
  if (today >= heldUntil) return null;
  const confirmed = db
    .prepare(
      `SELECT 1 FROM creditor_history
       WHERE creditor_id = ? AND event = 'confirmed' AND id > ? AND actor <> ?`,
    )
    .get(creditorId, change.id, change.actor);
  if (confirmed !== undefined) return null;
  return { changed_at: change.at, changed_by: change.actor, held_until: heldUntil };
}

/**
 * A second person vouches for the new account, lifting the hold. Refused for
 * the person who made the change — the point is that two people looked — and
 * when there is nothing to confirm.
 */
export function confirmCreditorBankAccount(db: Database.Database, id: number, actor: string, today = todayIso()): void {
  const current = getCreditor(db, id);
  const hold = bankChangeHold(db, id, today);
  if (hold === null) throw new DomainError(409, 'This bank account has no unconfirmed change');
  if (hold.changed_by === actor) {
    throw new DomainError(409, 'The person who changed the bank account cannot also confirm it — ask a colleague');
  }
  db.prepare(
    `INSERT INTO creditor_history (creditor_id, event, field, old_value, new_value, actor, at)
     VALUES (?, 'confirmed', 'iban', NULL, ?, ?, ?)`,
  ).run(id, current.iban, actor, nowIso());
}

/** A creditor with what a screen needs to warn about it. */
export function creditorDetail(db: Database.Database, id: number, today = todayIso()): Creditor & { bank_hold: BankChangeHold | null } {
  return { ...getCreditor(db, id), bank_hold: bankChangeHold(db, id, today) };
}

/** Every change ever made to a creditor, newest first. Append-only. */
export function creditorHistory(db: Database.Database, id: number): CreditorHistoryEntry[] {
  getCreditor(db, id);
  return db
    .prepare('SELECT * FROM creditor_history WHERE creditor_id = ? ORDER BY id DESC')
    .all(id) as CreditorHistoryEntry[];
}

/**
 * Delete a creditor, but only one nothing points at. A creditor with bills is
 * part of the payment history — the run items keep their own frozen copy of
 * the name and IBAN, but the bills would lose theirs. Its history stays.
 */
export function deleteCreditor(db: Database.Database, id: number, actor: string): void {
  const current = getCreditor(db, id);
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM bills WHERE creditor_id = ?').get(id) as {
    count: number;
  };
  if (count > 0) {
    throw new DomainError(409, `This creditor has ${count} bill(s) — they would lose their payee`);
  }
  db.transaction(() => {
    db.prepare(
      `INSERT INTO creditor_history (creditor_id, event, field, old_value, new_value, actor, at)
       VALUES (?, 'deleted', 'name', ?, NULL, ?, ?)`,
    ).run(id, current.name, actor, nowIso());
    db.prepare('DELETE FROM creditors WHERE id = ?').run(id);
  })();
}

// ── Bills ─────────────────────────────────────────────────────────────

export interface BillInput {
  creditorId: number;
  reference: string;
  remittance: string | null;
  amountCents: number;
  issueDate: string | null;
  dueDate: string;
  note: string | null;
  /** The MOD-06 purchase order and the net amount it is matched with. */
  poNumber?: string | null;
  netCents?: number | null;
  /** Set when the bill was read from a document rather than typed. */
  readFrom?: string | null;
  documentSha256?: string | null;
  /** The supplier's lines. Undefined on an edit keeps the ones the bill has; an array replaces them. */
  lines?: Omit<BillLine, 'position'>[];
  createdAt?: string;
}

function writeLines(db: Database.Database, billId: number, lines: Omit<BillLine, 'position'>[]): void {
  db.prepare('DELETE FROM bill_lines WHERE bill_id = ?').run(billId);
  const insert = db.prepare(
    `INSERT INTO bill_lines (bill_id, position, description, item_id, quantity, unit_code, unit_price_cents, net_cents, vat_rate)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((l, i) => insert.run(billId, i + 1, l.description, l.item_id, l.quantity, l.unit_code, l.unit_price_cents, l.net_cents, l.vat_rate));
}

export function billLines(db: Database.Database, billId: number): BillLine[] {
  return db
    .prepare('SELECT position, description, item_id, quantity, unit_code, unit_price_cents, net_cents, vat_rate FROM bill_lines WHERE bill_id = ? ORDER BY position')
    .all(billId) as BillLine[];
}

/** A bill is only editable while it is open — see the status ladder above. */
function requireOpen(bill: BillRow, action: string): void {
  if (bill.status === 'open') return;
  const why: Record<Exclude<BillStatus, 'open'>, string> = {
    scheduled: msg(`it is in payment run ${bill.payment_run_id ?? ''} — discard that run first`),
    paid: msg('it is already settled'),
    cancelled: msg('it is cancelled'),
  };
  throw new DomainError(409, `${msg(`Cannot ${action} this bill`)}: ${why[bill.status]}`);
}

/** A duplicate reference is the database's answer, translated for a human. */
function withDuplicateCheck<T>(db: Database.Database, creditorId: number, reference: string, run: () => T): T {
  const existing = db
    .prepare('SELECT id FROM bills WHERE creditor_id = ? AND reference = ?')
    .get(creditorId, reference) as { id: number } | undefined;
  if (existing !== undefined) {
    throw new DomainError(
      409,
      `${getCreditor(db, creditorId).name} already has a bill with reference "${reference}" (#${existing.id})`,
    );
  }
  return run();
}

export function createBill(db: Database.Database, input: BillInput): number {
  getCreditor(db, input.creditorId);
  // One transaction: a bill never exists without the lines it was saved with.
  return withDuplicateCheck(db, input.creditorId, input.reference, db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO bills
           (creditor_id, reference, remittance, amount_cents, issue_date, due_date, note, created_at, po_number, net_cents, read_from, document_sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.creditorId,
        input.reference,
        input.remittance,
        input.amountCents,
        input.issueDate,
        input.dueDate,
        input.note,
        input.createdAt ?? nowIso(),
        input.poNumber ?? null,
        input.netCents ?? null,
        input.readFrom ?? null,
        input.documentSha256 ?? null,
      );
    const billId = Number(info.lastInsertRowid);
    if (input.lines && input.lines.length > 0) writeLines(db, billId, input.lines);
    return billId;
  }));
}

/**
 * A bill that pays an employee's expense claim (server/expense-claims.ts) is
 * the claim's: its amount and reference are what MOD-11 approved, and it is
 * paid — not cancelled or deleted, which would leave the claim handed over
 * and never paid.
 */
function requireNotExpense(bill: BillRow, action: string): void {
  if (bill.expense_claim) throw new DomainError(409, `Cannot ${action} this bill: it pays expense claim ${bill.expense_claim} as approved in time tracking`);
}

export function updateBill(db: Database.Database, id: number, input: BillInput): void {
  const bill = getBill(db, id);
  requireOpen(bill, msg('edit'));
  if (bill.expense_claim && (input.amountCents !== bill.amount_cents || input.reference !== bill.reference || input.creditorId !== bill.creditor_id)) {
    requireNotExpense(bill, msg('change the amount, reference or payee of'));
  }
  getCreditor(db, input.creditorId);
  const changedKey = bill.creditor_id !== input.creditorId || bill.reference !== input.reference;
  const write = db.transaction((): void => {
    db.prepare(
      `UPDATE bills SET creditor_id = ?, reference = ?, remittance = ?, amount_cents = ?,
                        issue_date = ?, due_date = ?, note = ?, po_number = ?, net_cents = ?
       WHERE id = ?`,
    ).run(
      input.creditorId,
      input.reference,
      input.remittance,
      input.amountCents,
      input.issueDate,
      input.dueDate,
      input.note,
      input.poNumber ?? null,
      input.netCents ?? null,
      id,
    );
    if (input.lines !== undefined) writeLines(db, id, input.lines);
  });
  if (changedKey) withDuplicateCheck(db, input.creditorId, input.reference, write);
  else write();
}

/**
 * Delete a bill — only one that was never part of a payment run, not even a
 * discarded one. Once a file carrying it has left the building, the bill is
 * history: cancel it instead, and the record of what was sent survives.
 */
export function deleteBill(db: Database.Database, id: number): void {
  const bill = getBill(db, id);
  requireOpen(bill, msg('delete'));
  requireNotExpense(bill, msg('delete'));
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM payment_run_items WHERE bill_id = ?').get(id) as {
    count: number;
  };
  if (count > 0) {
    throw new DomainError(409, 'This bill has been in a payment run — cancel it instead of deleting it');
  }
  if (bill.documents.length > 0) {
    throw new DomainError(409, 'This bill keeps the invoice as it arrived, which has to stay — cancel it instead of deleting it');
  }
  if (db.prepare('SELECT 1 FROM bill_match_releases WHERE bill_id = ?').get(id)) {
    throw new DomainError(409, 'This bill was released although it did not match its order, which has to stay on record — cancel it instead of deleting it');
  }
  db.transaction(() => {
    db.prepare('DELETE FROM bill_match_checks WHERE bill_id = ?').run(id);
    db.prepare('DELETE FROM bill_lines WHERE bill_id = ?').run(id);
    db.prepare('DELETE FROM bills WHERE id = ?').run(id);
  })();
}

export function cancelBill(db: Database.Database, id: number, at?: string): void {
  const bill = getBill(db, id);
  requireOpen(bill, msg('cancel'));
  requireNotExpense(bill, msg('cancel'));
  db.prepare('UPDATE bills SET cancelled_at = ? WHERE id = ?').run(at ?? nowIso(), id);
}

/**
 * Record that a bill was settled outside a payment run — cash, a card, a
 * standing order, a transfer typed straight into the bank. A scheduled bill
 * is refused: its run is the record of how it is being paid, and marking the
 * bill alone would leave the run claiming to pay something already settled.
 */
export function markBillPaid(db: Database.Database, id: number, at?: string): void {
  requireOpen(getBill(db, id), msg('settle'));
  db.prepare('UPDATE bills SET paid_at = ? WHERE id = ?').run(at ?? nowIso(), id);
}

// ── Payment runs ──────────────────────────────────────────────────────

/** How this installation's own account is doing as a debtor. */
export function paymentConfig(
  seller: SellerConfig,
  batchBooking = false,
  bankingConfigured = false,
): PaymentConfig {
  const iban = normalizeIban(seller.iban ?? '');
  const ibanTrouble =
    iban === normalizeIban(PLACEHOLDER_IBAN) ? msg(`SELLER_IBAN is not a usable debtor account — it is still the shipped placeholder ${PLACEHOLDER_IBAN}`) : null;
  const ibanTypo = ibanTrouble === null ? ibanProblem(iban) : null;
  // EXAMPLEX passes the BIC format, so it used to go to the bank as the debtor
  // agent beside a real IBAN, and the bank refused the file.
  const placeholderBic = seller.bic !== undefined && normalizeBic(seller.bic) === PLACEHOLDER_BIC;
  const bic = seller.bic && !placeholderBic && isValidBic(seller.bic) ? normalizeBic(seller.bic) : null;
  const problems = [
    ibanTrouble ?? (ibanTypo === null ? null : `${msg('SELLER_IBAN is not a usable debtor account')}: ${ibanTypo}`),
    placeholderBic ? msg(`SELLER_BIC is still the shipped placeholder ${PLACEHOLDER_BIC} — set the bank's BIC, or set it empty: a SEPA file needs none`) : null,
  ].filter((p): p is string => p !== null);
  return {
    debtor_name: seller.name,
    debtor_iban: iban === '' ? '' : formatIban(iban),
    debtor_bic: bic,
    ready: problems.length === 0,
    problem: problems.length === 0 ? null : problems.join('. '),
    pain_version: PAIN_VERSION,
    batch_booking: batchBooking,
    banking_configured: bankingConfigured,
  };
}

/** The company's own address for the bank file, or 'missing' where it has no town or country. */
function payerAddress(seller: SellerConfig): DebtorAddress | 'missing' {
  const own = resolveAddress(seller, seller.addressLines, countryOfVatId(seller.vatId));
  if (sepaText(own.city ?? '', 35) === '' || !COUNTRY_RE.test(own.country ?? '')) return 'missing';
  return { street: own.street, postcode: own.postcode, town: own.city!, country: own.country! };
}

/**
 * `GrpHdr/MsgId` — 24 characters of "which file is this".
 *
 * A bank rejects a second file carrying a `MsgId` it has already seen, which
 * is exactly the protection wanted here, so the id must never repeat: the
 * random half is what keeps that true across a restored backup, where the row
 * ids start again from numbers that have already been used.
 */
function newMessageId(today: string): string {
  return `MOD04-${today.replace(/-/g, '')}-${randomBytes(4).toString('hex').toUpperCase()}`;
}

/**
 * `EndToEndId` — what comes back on the bank statement, so it leads with the
 * bill id (unique, and what the operator searches for) and then as much of the
 * supplier's own reference as the 35 characters allow.
 */
export function endToEndId(billId: number, reference: string): string {
  const tail = sepaText(reference, MAX_END_TO_END_ID).replace(/ /g, '-');
  const id = `B${billId}-${tail}`.slice(0, MAX_END_TO_END_ID).replace(/-+$/, '');
  return id === `B${billId}` || id === '' ? `B${billId}` : id;
}

export interface RunInput {
  billIds: number[];
  /** "YYYY-MM-DD" — when the bank should execute. Defaults to today. */
  executionDate?: string;
  createdBy?: string | null;
  batchBooking?: boolean;
  /**
   * `TAXS` marks every payment in the run as a Finanzamtszahlung.
   *
   * The code still lands on each individual transfer as `Purp/Cd`, because
   * the specification says coding it at batch level "ist nicht vorgesehen"
   * even when the whole batch is tax payments. A run-wide flag is an operator
   * convenience, not a claim about where the code goes on the wire.
   */
  categoryPurpose?: AustrianPurpose;
  /** The configured remittance format for that purpose, when there is one. */
  remittancePattern?: RegExp | null;
  /**
   * Write each payment's remittance in the EACT structured form so the
   * creditor's ledger can match it automatically. Ignored for a
   * Finanzamtszahlung, whose Ustrd has its own grammar.
   */
  structuredRemittance?: boolean;
  /**
   * MOD-06 is wired: a bill naming a purchase order is paid only when its
   * match is `matched` or `released` (server/bill-match.ts).
   */
  matchRequired?: boolean;
  createdAt?: string;
  today?: string;
}

interface RunStoredRow {
  id: number;
  message_id: string;
  execution_date: string;
  batch_booking: number;
  debtor_name: string;
  debtor_iban: string;
  debtor_bic: string | null;
  debtor_address: string | null;
  created_by: string | null;
  executed_at: string | null;
  discarded_at: string | null;
  created_at: string;
  submitted_at: string | null;
  rejected_at: string | null;
  banking_order_id: string | null;
  bank_status: string | null;
  bank_message: string | null;
  submission_started_at: string | null;
  pain_version: PainVersion;
  category_purpose: string | null;
  remittance_checked: number | null;
}

/**
 * Fold the timestamps into a label. Order is the ladder, most final first:
 * once the money moved or the file was thrown away, nothing earlier applies.
 */
/** What became of a bill that is no longer open, as a refusal names it: "SW-17 (scheduled)". */
const BILL_STATES: Record<BillStatus, string> = { open: msg('open'), scheduled: msg('scheduled'), paid: msg('paid'), cancelled: msg('cancelled') };

/** The states a refusal names ("This payment run is {status} — …"). */
export const RUN_STATES: Record<RunStatus, string> = { created: msg('created'), submitted: msg('submitted'), executed: msg('executed'), rejected: msg('rejected'), discarded: msg('discarded') };

function runStatus(row: {
  executed_at: string | null;
  discarded_at: string | null;
  submitted_at?: string | null;
  rejected_at?: string | null;
  submission_started_at?: string | null;
}): RunStatus {
  if (row.discarded_at !== null) return 'discarded';
  // Before `executed`: a person may have marked the run paid, and then the
  // bank refused it. The bank knows whether its money moved.
  if ((row.rejected_at ?? null) !== null) return 'rejected';
  if (row.executed_at !== null) return 'executed';
  // Handed over counts from the moment it starts, not from the answer.
  if ((row.submitted_at ?? row.submission_started_at ?? null) !== null) return 'submitted';
  return 'created';
}

/**
 * Turn a set of open bills into one payment run: the file, frozen.
 *
 * Everything that can go wrong is refused BEFORE a row is written — an
 * unconfigured or mistyped own IBAN, a bill that is not payable, a bill
 * already sitting in a live run, a creditor whose IBAN no longer validates, a
 * date in the past. The alternative is a half-built run and a file the bank
 * bounces, discovered by an operator who has already moved on.
 */
/**
 * The remittance line one bill goes out with.
 *
 * Ordinarily the bill's own payment reference. With `structuredRemittance` it
 * is the EACT form instead — `/CINV/<reference>/ <amount>/ <invoice date>` —
 * which the creditor's ledger can match automatically rather than by somebody
 * reading it. A Finanzamtszahlung is never restructured: its Ustrd carries the
 * tax periods and amounts and has its own grammar.
 */
function remittanceFor(
  bill: { reference: string; payment_reference: string; amount_cents: number; issue_date: string | null },
  input: RunInput,
): string {
  if (input.structuredRemittance !== true || input.categoryPurpose !== undefined) {
    return sepaText(bill.payment_reference, MAX_REMITTANCE);
  }
  // A bill without an issue date simply carries no date component. EACT drops
  // an unused trailing component with its separator, so this stays valid.
  const { remittance } = buildEactRemittance([
    {
      tag: 'CINV',
      reference: bill.reference,
      amountCents: bill.amount_cents,
      ...(bill.issue_date === null ? {} : { date: bill.issue_date }),
    },
  ]);
  // One invoice always fits; the fallback is here because `buildEactRemittance`
  // may legitimately omit an element and an empty Ustrd would be worse than an
  // unstructured one.
  return remittance === '' ? sepaText(bill.payment_reference, MAX_REMITTANCE) : remittance;
}

export function createPaymentRun(db: Database.Database, seller: SellerConfig, input: RunInput): number {
  const today = input.today ?? todayIso();
  const config = paymentConfig(seller, input.batchBooking ?? false);
  if (!config.ready) throw new DomainError(409, config.problem ?? 'No debtor account is configured');

  const ids = [...new Set(input.billIds)];
  if (ids.length === 0) throw new DomainError(422, 'Select at least one bill to pay');

  const executionDate = input.executionDate ?? today;
  if (!isCalendarDay(executionDate)) {
    throw new DomainError(422, 'Execution date must be a date in YYYY-MM-DD format', [
      { field: 'execution_date', message: 'must be a date in YYYY-MM-DD format' },
    ]);
  }
  // A bank cannot execute in the past; it would either reject the file or
  // silently move every payment to the next possible day, which is a
  // different promise from the one the screen made.
  if (executionDate < today) {
    throw new DomainError(422, 'Execution date cannot be in the past', [
      { field: 'execution_date', message: `must be ${today} or later` },
    ]);
  }

  const bills = ids.map((id) => getBill(db, id, today));
  const notPayable = bills.filter((b) => b.status !== 'open');
  if (notPayable.length > 0) {
    throw new DomainError(
      409,
      `Only open bills can be paid — not open any more: ${notPayable.map((b) => `${b.reference} (${BILL_STATES[b.status]})`).join(', ')}`,
    );
  }
  // A creditor whose account was just changed is not paid until a second
  // person confirms it — or the hold runs out (bankChangeHold). Refused, not
  // skipped: a run silently shorter than the selection is a supplier nobody
  // paid and nobody noticed.
  const redirected = bills.filter((b) => bankChangeHold(db, b.creditor_id, today) !== null);
  if (redirected.length > 0) {
    throw new DomainError(
      409,
      `New bank account not yet confirmed, held until the day named — ${redirected
        .map((b) => {
          const hold = bankChangeHold(db, b.creditor_id, today)!;
          return `${b.reference} (${b.creditor_name}, ${hold.changed_by}, ${hold.held_until})`;
        })
        .join('; ')}. A second person confirms it on the creditor.`,
    );
  }
  if (input.matchRequired) {
    const held = bills.filter((b) => b.match.state === 'held' || b.match.state === 'not_checked');
    if (held.length > 0) {
      throw new DomainError(
        409,
        `Held by the three-way match — ${held
          .map((b) => `${b.reference} (${b.po_number})`)
          .join(', ')}. Wait for the goods, or release it with a reason.`,
      );
    }
  }

  const items = bills.map((bill, index) => ({
    bill_id: bill.id,
    position: index + 1,
    // A Finanzamtszahlung's EndToEndId is the 9-digit Ordnungsbegriff, which
    // is what the tax office books against — so the bill's reference is used
    // verbatim rather than prefixed with the bill id. `taxAccountProblem`
    // refuses it below if it is not one.
    end_to_end_id:
      input.categoryPurpose === 'TAXS'
        ? bill.reference.replace(/\s+/g, '')
        : endToEndId(bill.id, bill.reference),
    amount_cents: bill.amount_cents,
    creditor_name: bill.creditor_name,
    creditor_iban: bill.creditor_iban,
    creditor_bic: bill.creditor_bic,
    remittance: remittanceFor(bill, input),
  }));

  // The bank's own file check, run here where the fields can still be fixed.
  const problems = validateSepaInstruction(
    {
    message_id: 'PREFLIGHT',
    created_at: input.createdAt ?? nowIso(),
    execution_date: executionDate,
    batch_booking: config.batch_booking,
    debtor_name: config.debtor_name,
    debtor_iban: normalizeIban(seller.iban),
    debtor_bic: config.debtor_bic,
    payments: items.map((item) => ({
      end_to_end_id: item.end_to_end_id,
      amount_cents: item.amount_cents,
      creditor_name: item.creditor_name,
      creditor_iban: item.creditor_iban,
      creditor_bic: item.creditor_bic,
      remittance: item.remittance,
      ...(input.categoryPurpose === 'TAXS' ? { purpose: 'TAXS' as const } : {}),
    })),
    },
    input.remittancePattern ?? null,
  );
  const debtorAddress = needsDebtorAddress(seller.iban, items.map((item) => item.creditor_iban)) ? payerAddress(seller) : null;
  if (debtorAddress === 'missing') {
    problems.push({
      field: 'debtor_address',
      message: "your own town and country are needed for a payment to or from a bank outside the EEA (Switzerland, United Kingdom …) — set the company's address in the settings",
    });
  }
  if (problems.length > 0) {
    // Name the bill, not the array index: "payments[2]" means nothing on a
    // screen that lists bills by their supplier's reference.
    const details = problems.map((problem) => {
      const at = /^payments\[(\d+)\]\.(.+)$/.exec(problem.field);
      if (!at) return problem;
      const bill = bills[Number(at[1])];
      return { field: `bill:${bill?.id ?? at[1]}.${at[2]}`, message: `${bill?.reference ?? ''}: ${problem.message}` };
    });
    throw new DomainError(422, 'This payment run cannot be turned into a bank file', details);
  }

  const createdAt = input.createdAt ?? nowIso();
  return db.transaction((): number => {
    const info = db
      .prepare(
        `INSERT INTO payment_runs
           (message_id, execution_date, batch_booking, debtor_name, debtor_iban, debtor_bic, debtor_address, created_by,
            category_purpose, remittance_checked, pain_version, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newMessageId(today),
        executionDate,
        config.batch_booking ? 1 : 0,
        config.debtor_name,
        normalizeIban(seller.iban),
        config.debtor_bic,
        debtorAddress === null ? null : JSON.stringify(debtorAddress),
        input.createdBy ?? null,
        input.categoryPurpose ?? null,
        // 1 whenever there is a purpose: the PSA formats are published and
        // shipped, so a run either has no Austrian format to check or has been
        // checked against one. Runs made before those patterns arrived kept a
        // stored 0 and keep it — the column exists to tell those apart.
        input.categoryPurpose === undefined ? null : 1,
        PAIN_VERSION,
        createdAt,
      );
    const runId = Number(info.lastInsertRowid);
    const insert = db.prepare(
      `INSERT INTO payment_run_items
         (run_id, bill_id, position, end_to_end_id, amount_cents,
          creditor_name, creditor_iban, creditor_bic, remittance, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    );
    for (const item of items) {
      try {
        insert.run(
          runId,
          item.bill_id,
          item.position,
          item.end_to_end_id,
          item.amount_cents,
          item.creditor_name,
          item.creditor_iban,
          item.creditor_bic,
          item.remittance,
        );
      } catch (err) {
        // The partial unique index in db.ts fired: something else put this
        // bill in a live run between the check above and this insert.
        if (String(err).includes('idx_run_items_live_bill')) {
          throw new DomainError(409, `Bill ${item.bill_id} is already in a payment run`);
        }
        throw err;
      }
    }
    return runId;
  })();
}

function runRow(db: Database.Database, row: RunStoredRow, known?: { count: number; total: number }): PaymentRunRow {
  const totals =
    known ??
    (db
      .prepare('SELECT COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS total FROM payment_run_items WHERE run_id = ?')
      .get(row.id) as { count: number; total: number });
  return {
    id: row.id,
    message_id: row.message_id,
    execution_date: row.execution_date,
    status: runStatus(row),
    debtor_name: row.debtor_name,
    debtor_iban: row.debtor_iban,
    debtor_bic: row.debtor_bic,
    item_count: totals.count,
    total_cents: totals.total,
    created_by: row.created_by,
    created_at: row.created_at,
    executed_at: row.executed_at,
    discarded_at: row.discarded_at,
    submitted_at: row.submitted_at ?? null,
    rejected_at: row.rejected_at ?? null,
    banking_order_id: row.banking_order_id ?? null,
    pain_version: row.pain_version,
    bank_status: row.bank_status ?? (row.submission_started_at ? 'unknown' : null),
    bank_message: row.bank_message ?? null,
    category_purpose: (row.category_purpose ?? null) as 'TAXS' | null,
    remittance_format_checked:
      row.remittance_checked === null || row.remittance_checked === undefined ? null : row.remittance_checked === 1,
  };
}

/**
 * Every run, unpaged: a run is one deliberate act by a person — a few a month —
 * so the list stays short where bills and invoices grow. The counts come in
 * the same query rather than one more per run.
 */
export function listPaymentRuns(db: Database.Database): PaymentRunRow[] {
  const rows = db
    .prepare(
      `SELECT r.*, COALESCE(t.count, 0) AS item_count_, COALESCE(t.total, 0) AS total_cents_
       FROM payment_runs r
       LEFT JOIN (SELECT run_id, COUNT(*) AS count, SUM(amount_cents) AS total FROM payment_run_items GROUP BY run_id) t
         ON t.run_id = r.id
       ORDER BY r.id DESC`,
    )
    .all() as (RunStoredRow & { item_count_: number; total_cents_: number })[];
  return rows.map((row) => runRow(db, row, { count: row.item_count_, total: row.total_cents_ }));
}

function getRun(db: Database.Database, id: number): RunStoredRow {
  const row = db.prepare('SELECT * FROM payment_runs WHERE id = ?').get(id) as RunStoredRow | undefined;
  if (row === undefined) throw new DomainError(404, 'Payment run not found');
  return row;
}

export function paymentRunDetail(db: Database.Database, id: number): PaymentRunDetail {
  const row = getRun(db, id);
  const items = db
    .prepare(
      `SELECT i.bill_id, i.position, i.end_to_end_id, i.amount_cents,
              i.creditor_name, i.creditor_iban, i.creditor_bic, i.remittance,
              i.bank_status, i.bank_message,
              b.reference AS reference
       FROM payment_run_items i
       JOIN bills b ON b.id = i.bill_id
       WHERE i.run_id = ?
       ORDER BY i.position`,
    )
    .all(id) as PaymentRunItem[];
  return { ...runRow(db, row), items };
}

/**
 * The file for a run — rebuilt from the frozen snapshot every time, and
 * therefore identical every time. Nothing here reads a creditor, the seller
 * config or the clock.
 */
export function paymentRunXml(db: Database.Database, id: number): string {
  const row = getRun(db, id);
  const detail = paymentRunDetail(db, id);
  const instruction: SepaInstruction = {
    message_id: row.message_id,
    created_at: row.created_at,
    execution_date: row.execution_date,
    batch_booking: row.batch_booking === 1,
    debtor_name: row.debtor_name,
    debtor_iban: row.debtor_iban,
    debtor_bic: row.debtor_bic,
    debtor_address: row.debtor_address === null ? null : (JSON.parse(row.debtor_address) as DebtorAddress),
    // Read back from the run, never recomputed: the file must be identical
    // every time it is rebuilt, and a purpose taken from today's config would
    // change a run made under a different one.
    payments: detail.items.map((item) => ({
      end_to_end_id: item.end_to_end_id,
      amount_cents: item.amount_cents,
      creditor_name: item.creditor_name,
      creditor_iban: item.creditor_iban,
      creditor_bic: item.creditor_bic,
      remittance: item.remittance,
      ...(row.category_purpose === 'TAXS' ? { purpose: 'TAXS' as const } : {}),
    })),
  };
  // No pattern here on purpose: the run was checked against the configured
  // format when it was made, and re-checking it against a format that may have
  // been changed since would make a stored run unbuildable.
  const problems = validateSepaInstruction(instruction);
  if (problems.length > 0) {
    // Unreachable through the API — createPaymentRun validates the same
    // instruction before storing it — and worth failing loudly if a hand-edited
    // database ever makes it reachable, rather than emitting a broken file.
    throw new DomainError(500, 'The stored payment run is not a valid SEPA instruction', problems);
  }
  return buildPain001(instruction, row.pain_version);
}

/** Filename for a downloaded run: the MsgId is what the bank calls it too. */
export function paymentRunFilename(messageId: string): string {
  return `sepa-${messageId.toLowerCase()}.xml`;
}

// ── Sending the file over EBICS (PS-12 Banking) ────────────────────────

/** What PS-12 said about the order, as this module needs it. */
export interface BankSubmission {
  /** PS-12's own id for the order — the handle for every later question. */
  orderId: string;
  /** `accepted`, `rejected`, `failed`, or a mid-flight status. */
  status: string;
  message: string | null;
  /** On `partial`: the transfers the bank named, by EndToEndId. */
  transfers?: { end_to_end_id: string; status: 'settled' | 'rejected' | 'contested'; reason: string | null }[];
  /** On `partial`: what became of the transfers it did not name. */
  otherTransfers?: 'settled' | 'open';
}

/**
 * Claim a run for sending, before anything leaves the house.
 *
 * One conditional UPDATE, so of two requests at the same moment one wins; and
 * from here on the run is `submitted`, so nobody can discard it while its file
 * is on the way to the bank — that would release its bills into a second run.
 */
export function beginSubmission(db: Database.Database, id: number, at = nowIso()): PaymentRunRow {
  const run = assertRunSubmittable(db, id);
  const claimed = db
    .prepare(
      `UPDATE payment_runs SET submission_started_at = ?
        WHERE id = ? AND submission_started_at IS NULL AND submitted_at IS NULL
          AND executed_at IS NULL AND discarded_at IS NULL AND rejected_at IS NULL`,
    )
    .run(at, id);
  if (claimed.changes !== 1) throw new DomainError(409, 'This payment run is already being sent to the bank');
  return run;
}

/** The file certainly never left: the run is as sendable as it was before. */
export function cancelSubmission(db: Database.Database, id: number): void {
  db.prepare('UPDATE payment_runs SET submission_started_at = NULL WHERE id = ? AND submitted_at IS NULL').run(id);
}

/**
 * Record what the bank did with a run.
 *
 * The outcomes are deliberately not collapsed, because the operator's
 * next move differs completely:
 *
 * - **accepted** — the run is `submitted`. Its bills stay `scheduled`: the
 *   bank taking the file is not the bank having paid it.
 * - **settled** — a payment status report said the money moved (ISO 20022
 *   `ACSC`). THIS is what settles the bills, and it is the whole point of the
 *   download half: a run that used to need a human to come back and press
 *   "mark executed" now closes itself on the bank's own word.
 * - **partial** — the bank refused some of the transfers. Exactly those items
 *   go inactive; the others stay where they are, or are settled once the bank
 *   says so. Releasing them all is how thirty-nine good transfers get paid a
 *   second time because the fortieth bounced.
 * - **rejected** — the bank refused all of it, so nobody acted on it: the run is
 *   `rejected` and its items go inactive, releasing the bills back to `open`
 *   so a corrected run can be built. That run gets a fresh `MsgId`, which is
 *   what the bank's own duplicate check requires.
 * - **failed** — the conversation broke and whether the bank has the file is
 *   UNKNOWN. This is the dangerous one, so it behaves like `accepted`: the run
 *   is `submitted` and the bills stay scheduled. Releasing bills whose file may
 *   be in a bank's queue is how the same invoice gets paid twice. The stored
 *   `bank_status` is what the screens use to say so out loud.
 */
export function recordBankSubmission(
  db: Database.Database,
  id: number,
  submission: BankSubmission,
  at?: string,
): void {
  const row = getRun(db, id);
  const when = at ?? nowIso();
  // Both are exact matches, and that is deliberate rather than incidental.
  //
  // PS-12 reports `contested` when the bank has said both yes and no about one
  // order — a settlement and a refusal for the same MsgId, in either order,
  // which is ordinary bank behaviour (a SEPA return lands days after a
  // settlement). It refuses to pick a side because the choice lands HERE: a
  // `rejected` releases this run's items back into the pool, so treating a
  // contested order as refused invites a second payment for an invoice that
  // was in fact paid. Anything that is neither of these two words stores the
  // status and touches nothing — which is exactly right for `contested`, and
  // for any status a later PS-12 adds.
  const rejected = submission.status === 'rejected';
  const settled = submission.status === 'settled';

  db.transaction(() => {
    db.prepare(
      `UPDATE payment_runs
          SET banking_order_id = ?, bank_status = ?, bank_message = ?,
              submitted_at = COALESCE(submitted_at, ?), rejected_at = ?
        WHERE id = ?`,
    ).run(submission.orderId, submission.status, submission.message, when, rejected ? when : null, id);

    // Thrown away here, but the bank answers all the same: keep its word on
    // the run, for the person who has to find out why. Its bills may be in
    // another run by now, so nothing else is touched.
    if (row.discarded_at !== null) return;

    if (rejected) {
      withdrawPayment(db, row, null);
      db.prepare('UPDATE payment_run_items SET active = 0 WHERE run_id = ?').run(row.id);
    }

    if (submission.status === 'partial') recordTransfers(db, row, submission, when);

    if (settled) settleRun(db, row, when);
  })();
}

/** What `markRunExecuted` does too; only who says so differs: the bank, or a person. */
function settleRun(db: Database.Database, row: RunStoredRow, when: string): void {
  if (row.executed_at !== null) return;
  // The run's items stay ACTIVE, so its bills can never be pulled into a
  // second run. An inactive one was refused by the bank and is not paid.
  db.prepare('UPDATE payment_runs SET executed_at = ? WHERE id = ?').run(when, row.id);
  db.prepare(
    `UPDATE bills SET paid_at = ?
     WHERE paid_at IS NULL AND cancelled_at IS NULL
       AND id IN (SELECT bill_id FROM payment_run_items WHERE run_id = ? AND active = 1)`,
  ).run(when, row.id);
}

/**
 * The bank refused what somebody had already marked as paid: the bill is owed
 * after all. Only a `paid_at` this run itself set is taken back — a bill paid
 * by other means keeps it.
 */
function withdrawPayment(db: Database.Database, row: RunStoredRow, billId: number | null): void {
  if (row.executed_at === null) return;
  db.prepare(
    `UPDATE bills SET paid_at = NULL
      WHERE paid_at = @executed
        AND id IN (SELECT bill_id FROM payment_run_items WHERE run_id = @run AND active = 1 AND (@bill IS NULL OR bill_id = @bill))`,
  ).run({ executed: row.executed_at, run: row.id, bill: billId });
}

/** A partly executed file: each transfer gets its own ending. */
function recordTransfers(db: Database.Database, row: RunStoredRow, submission: BankSubmission, when: string): void {
  const items = db
    .prepare('SELECT id, bill_id, end_to_end_id, active FROM payment_run_items WHERE run_id = ?')
    .all(row.id) as { id: number; bill_id: number; end_to_end_id: string; active: number }[];
  const named = new Map((submission.transfers ?? []).map((t) => [t.end_to_end_id, t]));
  // Tax payments of one office share their EndToEndId, which is the tax
  // account. The bank's word on such an id does not say which of them it
  // means, so neither is released: a person looks.
  const ambiguous = (id: string) => items.filter((i) => i.end_to_end_id === id).length > 1;

  for (const item of items) {
    const transfer = named.get(item.end_to_end_id);
    if (transfer && ambiguous(item.end_to_end_id)) {
      db.prepare('UPDATE payment_run_items SET bank_status = ?, bank_message = ? WHERE id = ?').run(
        'contested',
        `the bank answered "${transfer.status}" for one of several transfers with this end-to-end id`,
        item.id,
      );
      continue;
    }
    const status = transfer?.status ?? (submission.otherTransfers === 'settled' ? 'settled' : null);
    if (status === null || item.active === 0) continue;
    db.prepare('UPDATE payment_run_items SET bank_status = ?, bank_message = ? WHERE id = ?').run(status, transfer?.reason ?? null, item.id);
    if (status === 'rejected') {
      withdrawPayment(db, row, item.bill_id);
      db.prepare('UPDATE payment_run_items SET active = 0 WHERE id = ?').run(item.id);
    } else if (status === 'settled') {
      db.prepare('UPDATE bills SET paid_at = ? WHERE id = ? AND paid_at IS NULL AND cancelled_at IS NULL').run(when, item.bill_id);
    }
  }

  // Nothing left to wait for: the run is done, whatever was refused in it.
  const open = db
    .prepare("SELECT COUNT(*) AS n FROM payment_run_items WHERE run_id = ? AND active = 1 AND bank_status IS NOT 'settled'")
    .get(row.id) as { n: number };
  if (open.n === 0 && row.executed_at === null) db.prepare('UPDATE payment_runs SET executed_at = ? WHERE id = ?').run(when, row.id);
}

/**
 * May this run be handed to the bank at all?
 *
 * Separate from `recordBankSubmission` so the check can run BEFORE the call
 * that moves money, and so the route can refuse without a network round trip.
 */
export function assertRunSubmittable(db: Database.Database, id: number): PaymentRunRow {
  const run = runRow(db, getRun(db, id));
  if (run.status !== 'created') {
    throw new DomainError(
      409,
      run.status === 'submitted'
        ? run.banking_order_id === null
          ? 'This payment run is being sent to the bank, or was and no answer came back — refresh its status'
          : `This payment run was already sent to the bank as ${run.banking_order_id}`
        : `This payment run is ${run.status} — only a run that has not been sent can be submitted`,
    );
  }
  if (run.item_count === 0) throw new DomainError(409, 'This payment run has no transfers');
  return run;
}

/**
 * The bank executed the file: every bill in the run is settled, in one
 * transaction. The run stays live (its items keep `active = 1`), so its bills
 * can never be pulled into a second run.
 */
export function markRunExecuted(db: Database.Database, id: number, at?: string): void {
  const row = getRun(db, id);
  const status = runStatus(row);
  // `submitted` is allowed as well as `created`: sending the file over EBICS
  // and confirming the bank actually paid it are two different facts, and the
  // second one still arrives by hand until phase 6 reads camt.053.
  if (status !== 'created' && status !== 'submitted') {
    throw new DomainError(409, `This payment run is already ${status}`);
  }
  db.transaction(() => settleRun(db, row, at ?? nowIso()))();
}

/**
 * Throw the run away: it was never uploaded, or the bank refused it. Its
 * items go inactive, which releases the bills back to `open` — the only way a
 * bill ever leaves a run. The run itself is kept, because "we produced this
 * file and then did not use it" is exactly the thing an operator needs to see
 * when a payment goes missing.
 *
 * A discarded run is never re-usable: the next run gets a new `MsgId`, so a
 * file the bank might have seen can never be produced a second time.
 */
export function discardRun(db: Database.Database, id: number, at?: string): void {
  const row = getRun(db, id);
  const status = runStatus(row);
  // A run already handed to the bank cannot be discarded, and that is the
  // point: discarding releases its bills, and releasing bills whose file may
  // be sitting in a bank's queue is how the same invoice gets paid twice.
  if (status !== 'created') {
    throw new DomainError(409, `This payment run is ${status} — it cannot be discarded`);
  }
  releaseRun(db, id, at);
}

/**
 * A person checked with the bank: the file never arrived there.
 *
 * The way out of an unknown outcome, which nothing in this stack can resolve
 * by itself. Offered only for one: a file the bank confirmed is not a matter
 * of opinion.
 */
export function releaseUnsentRun(db: Database.Database, id: number, at?: string): void {
  const run = runRow(db, getRun(db, id));
  if (run.status !== 'submitted' || (run.bank_status !== 'failed' && run.bank_status !== 'unknown')) {
    throw new DomainError(409, 'Only a run whose arrival at the bank is unknown can be released');
  }
  releaseRun(db, id, at);
}

function releaseRun(db: Database.Database, id: number, at?: string): void {
  const when = at ?? nowIso();
  db.transaction(() => {
    db.prepare('UPDATE payment_runs SET discarded_at = ? WHERE id = ?').run(when, id);
    db.prepare('UPDATE payment_run_items SET active = 0 WHERE run_id = ?').run(id);
  })();
}

/** Totals for the payables screens — the same numbers the list adds up to. */
export function payablesSummary(
  db: Database.Database,
  today = todayIso(),
): { open_count: number; open_cents: number; overdue_count: number; overdue_cents: number; scheduled_count: number; scheduled_cents: number } {
  // One aggregate over the same status the list derives: the screen shows the
  // totals beside a single page, so they cannot come from adding up the page.
  return db
    .prepare(
      `SELECT
         COALESCE(SUM(status = 'open'), 0)                                  AS open_count,
         COALESCE(SUM(CASE WHEN status = 'open' THEN amount_cents END), 0)  AS open_cents,
         COALESCE(SUM(status = 'open' AND due_date < @today), 0)            AS overdue_count,
         COALESCE(SUM(CASE WHEN status = 'open' AND due_date < @today THEN amount_cents END), 0) AS overdue_cents,
         COALESCE(SUM(status = 'scheduled'), 0)                             AS scheduled_count,
         COALESCE(SUM(CASE WHEN status = 'scheduled' THEN amount_cents END), 0) AS scheduled_cents
       FROM (SELECT ${BILL_STATUS_SQL} AS status, b.amount_cents, b.due_date
             FROM bills b LEFT JOIN payment_run_items live ON live.bill_id = b.id AND live.active = 1)`,
    )
    .get({ today }) as ReturnType<typeof payablesSummary>;
}
