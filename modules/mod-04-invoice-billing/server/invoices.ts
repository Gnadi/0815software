import type Database from 'better-sqlite3';
import { AT_FOOD_RATE } from '../shared/vat.js';
import {
  computeTotals,
  fitsQuantityDecimals,
  LINE_ROUNDING,
  lineNetCents,
  QUANTITY_DECIMALS,
  type LineRounding,
  type Totals,
  type VatRounding,
  withVatRounding,
} from '../shared/money.js';
import type {
  CreditNote,
  Customer,
  InvoiceDetail,
  InvoiceLine,
  InvoiceRow,
  InvoiceStatus,
  Ledger,
  LedgerEntry,
  Payment,
  PaymentReversal,
  PaymentReversalKind,
  PaymentStatus,
  StoredStatus,
  TaxExemptionCategory,
  VatBreakdownRow,
} from '../shared/types.js';
import { DEFAULT_UNIT, type UnitCode } from '../shared/units.js';
import { businessDate } from './business-date.js';
import { houseLanguage } from './language.js';
import { msg } from '../shared/i18n.js';
import { reportReleased } from './source-reports.js';
import { lineNetSql, PAYMENT_MOVEMENTS_SQL } from './db.js';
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

/**
 * "YYYY-MM-DD" for today in the business time zone (server/business-date.ts):
 * the issue date when none is given, and the reference date for "overdue".
 */
export function todayIso(): string {
  return businessDate();
}

/** date + n days, both as "YYYY-MM-DD". */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function requireRow<T>(row: T | undefined, what: string): T {
  if (row === undefined) throw new DomainError(404, `${what} not found`);
  return row;
}

export function getCustomer(db: Database.Database, id: number): Customer {
  return requireRow(
    db.prepare('SELECT * FROM customers WHERE id = ?').get(id) as Customer | undefined,
    'Customer',
  );
}

interface InvoiceStoredRow {
  id: number;
  origin_offer_number: string | null;
  number: string | null;
  customer_id: number;
  status: StoredStatus;
  issue_date: string | null;
  due_date: string | null;
  payment_terms_days: number;
  note: string | null;
  cancelled_at: string | null;
  /** The business date of `cancelled_at`, fixed when cancelling (db.ts). */
  cancelled_on: string | null;
  cancellation_reason: string | null;
  cancelled_by: string | null;
  /** The language it was issued in (server/document-language.ts); null on a draft. */
  language: string | null;
  created_at: string;
  buyer_reference: string | null;
  delivery_date: string | null;
  tax_exemption_category: TaxExemptionCategory | null;
  tax_exemption_reason: string | null;
  seller_snapshot: string | null;
  buyer_snapshot: string | null;
  /** Fixed at finalize; NULL on a draft. See `roundingOf`. */
  line_rounding: LineRounding | null;
  /** The service period (BG-14), both days inclusive, or both NULL. */
  period_start: string | null;
  period_end: string | null;
}

export function getInvoice(db: Database.Database, id: number): InvoiceStoredRow {
  return requireRow(
    db.prepare('SELECT * FROM invoices WHERE id = ?').get(id) as InvoiceStoredRow | undefined,
    'Invoice',
  );
}

/**
 * The rounding an invoice's amounts are computed with (shared/money.ts,
 * `LineRounding`): the one it was finalized under, and for a draft the
 * current one. An invoice and its credit notes share it.
 */
export function roundingOf(invoice: { line_rounding: LineRounding | null }): LineRounding {
  return invoice.line_rounding ?? LINE_ROUNDING;
}

/** The lines of an invoice, each with its net as the invoice rounds it. */
export function invoiceLines(db: Database.Database, invoiceId: number): InvoiceLine[] {
  const rounding = roundingOf(getInvoice(db, invoiceId));
  const rows = db
    .prepare('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY position, id')
    .all(invoiceId) as Omit<InvoiceLine, 'net_cents'>[];
  return rows.map((row) => ({ ...row, net_cents: lineNetCents(row, rounding) }));
}

/** An invoice's totals, rounded as the invoice is. */
export function invoiceTotals(db: Database.Database, invoiceId: number): Totals {
  return computeTotals(invoiceLines(db, invoiceId), roundingOf(getInvoice(db, invoiceId)));
}

function paidCents(db: Database.Database, invoiceId: number): number {
  const row = db
    .prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS paid FROM (${PAYMENT_MOVEMENTS_SQL}) WHERE invoice_id = ?`)
    .get(invoiceId) as { paid: number };
  return row.paid;
}

interface CreditNoteStoredRow {
  id: number;
  invoice_id: number;
  seq: number;
  number: string;
  issue_date: string;
  reason: string;
  actor: string;
  created_at: string;
}

/** The credit notes of an invoice, oldest first, each with its own totals. */
export function creditNotesOf(db: Database.Database, invoiceId: number): CreditNote[] {
  const notes = db
    .prepare('SELECT * FROM credit_notes WHERE invoice_id = ? ORDER BY seq')
    .all(invoiceId) as CreditNoteStoredRow[];
  if (notes.length === 0) return [];
  const invoice = getInvoice(db, invoiceId);
  return notes.map((note) => toCreditNote(db, note, invoice.number!, roundingOf(invoice)));
}

function toCreditNote(db: Database.Database, note: CreditNoteStoredRow, invoiceNumber: string, rounding: LineRounding): CreditNote {
  const rows = db
    .prepare('SELECT * FROM credit_note_lines WHERE credit_note_id = ? ORDER BY position, id')
    .all(note.id) as (Omit<InvoiceLine, 'net_cents' | 'invoice_id'> & { credit_note_id: number })[];
  const lines: InvoiceLine[] = rows.map(({ credit_note_id: _cn, ...row }) => ({
    ...row,
    invoice_id: note.invoice_id,
    net_cents: lineNetCents(row, rounding),
  }));
  const vatRounding = creditNoteVatRounding(db, note.id);
  const totals = withVatRounding(computeTotals(lines, rounding), vatRounding);
  return {
    id: note.id,
    invoice_id: note.invoice_id,
    invoice_number: invoiceNumber,
    number: note.number,
    issue_date: note.issue_date,
    reason: note.reason,
    lines,
    vat_breakdown: totals.by_rate,
    vat_rounding: vatRounding,
    net_cents: totals.net_cents,
    vat_cents: totals.vat_cents,
    gross_cents: totals.gross_cents,
    actor: note.actor,
    created_at: note.created_at,
  };
}

export function creditNoteVatRounding(db: Database.Database, creditNoteId: number): VatRounding[] {
  return db.prepare('SELECT vat_rate, cents FROM credit_note_vat_rounding WHERE credit_note_id = ? ORDER BY vat_rate').all(creditNoteId) as VatRounding[];
}

export function getCreditNote(db: Database.Database, id: number): CreditNote {
  const note = requireRow(
    db.prepare('SELECT * FROM credit_notes WHERE id = ?').get(id) as CreditNoteStoredRow | undefined,
    'Credit note',
  );
  const invoice = getInvoice(db, note.invoice_id);
  return toCreditNote(db, note, invoice.number!, roundingOf(invoice));
}

/**
 * Per VAT rate, what a further credit note may still take back: the
 * invoice's base and VAT minus every credit note's. Both, not only the base —
 * each document rounds its VAT on its own base, so two half credits could
 * otherwise return a cent more VAT than the invoice charged.
 */
export function creditableByRate(db: Database.Database, invoiceId: number): VatBreakdownRow[] {
  const invoiced = invoiceTotals(db, invoiceId).by_rate;
  const notes = creditNotesOf(db, invoiceId);
  return invoiced.map((row) => {
    const taken = notes.flatMap((n) => n.vat_breakdown).filter((r) => r.rate === row.rate);
    return {
      rate: row.rate,
      base_cents: row.base_cents - taken.reduce((sum, r) => sum + r.base_cents, 0),
      vat_cents: row.vat_cents - taken.reduce((sum, r) => sum + r.vat_cents, 0),
    };
  });
}

function creditedCents(db: Database.Database, invoiceId: number): number {
  return creditNotesOf(db, invoiceId).reduce((sum, n) => sum + n.gross_cents, 0);
}

/** What the customer still owes on an issued invoice; may be negative after a credit on a paid one. */
function owedCents(grossCents: number, credited: number): number {
  return grossCents - credited;
}

function paymentStatusOf(owed: number, paid: number): PaymentStatus {
  if (paid <= 0) return 'unpaid';
  return paid >= owed ? 'paid' : 'partially_paid';
}

/**
 * Derived lifecycle status: "paid" is a sent invoice whose payments cover
 * what is owed. One credited in full without a payment stays "sent" with
 * nothing open — nobody paid it.
 */
function derivedStatus(stored: StoredStatus, owed: number, paid: number): InvoiceStatus {
  if (stored === 'sent' && owed > 0 && paid >= owed) return 'paid';
  return stored;
}

function isOverdue(status: InvoiceStatus, dueDate: string | null, open: number, today: string): boolean {
  return status === 'sent' && open > 0 && dueDate !== null && dueDate < today;
}

function toRow(
  db: Database.Database,
  invoice: InvoiceStoredRow,
  today: string,
): { row: InvoiceRow; lines: InvoiceLine[] } {
  const lines = invoiceLines(db, invoice.id);
  const totals = computeTotals(lines, roundingOf(invoice));
  const paid = paidCents(db, invoice.id);
  const credited = invoice.status === 'draft' ? 0 : creditedCents(db, invoice.id);
  const owed = owedCents(totals.gross_cents, credited);
  const status = derivedStatus(invoice.status, owed, paid);
  const open = invoice.status === 'sent' ? Math.max(0, owed - paid) : 0;
  const customer = db
    .prepare('SELECT name FROM customers WHERE id = ?')
    .get(invoice.customer_id) as { name: string };
  return {
    lines,
    row: {
      id: invoice.id,
      number: invoice.number,
      customer_id: invoice.customer_id,
      customer_name: customer.name,
      status,
      payment_status: paymentStatusOf(owed, paid),
      issue_date: invoice.issue_date,
      due_date: invoice.due_date,
      overdue: isOverdue(status, invoice.due_date, open, today),
      net_cents: totals.net_cents,
      vat_cents: totals.vat_cents,
      gross_cents: totals.gross_cents,
      credited_cents: credited,
      paid_cents: paid,
      open_cents: open,
      created_at: invoice.created_at,
    },
  };
}

export interface ListOptions {
  search?: string;
  status?: InvoiceStatus;
  overdueOnly?: boolean;
}

/**
 * Every invoice with its money, derived in SQL exactly as `toRow` derives it
 * in JS: line nets with the invoice's own rounding (`lineNetSql`, the
 * function the report views use), VAT once per rate, credit notes rounded on
 * their own bases. Deriving status and "overdue" here is what lets the
 * filters run before LIMIT — filtering a page afterwards would hand back
 * short pages and a `total` that counts rows the filter drops.
 *
 * `picked` says WHOSE money is derived: what the stored columns already settle
 * (search, draft, cancelled, not yet due) or the ids given. Adding up every
 * invoice ever issued to show fifty of them held the whole module up — the
 * database answers one question at a time.
 */
function invoiceListSql(opts: ListOptions, today: string, ids?: number[]): { sql: string; params: unknown[] } {
  const status = opts.status ?? null;
  const picked = pickedSql(opts, today, ids);
  const sql = `
    WITH picked AS MATERIALIZED (${picked.sql}), inv_rate AS (
      SELECT l.invoice_id, l.vat_rate, SUM(${lineNetSql('l', 'li')}) AS base
      FROM picked CROSS JOIN invoice_lines l ON l.invoice_id = picked.id JOIN invoices li ON li.id = l.invoice_id
      GROUP BY l.invoice_id, l.vat_rate
    ), inv_money AS (
      SELECT invoice_id, SUM(base) AS net, SUM(CAST(ROUND(base * ROUND(vat_rate * 100) / 10000.0) AS INTEGER)) AS vat
      FROM inv_rate GROUP BY invoice_id
    ), cn_rate AS (
      SELECT cn.invoice_id, l.credit_note_id, l.vat_rate, SUM(${lineNetSql('l', 'li')}) AS base
      FROM credit_note_lines l
      JOIN credit_notes cn ON cn.id = l.credit_note_id
      JOIN invoices li ON li.id = cn.invoice_id
      WHERE cn.invoice_id IN (SELECT id FROM picked)
      GROUP BY cn.invoice_id, l.credit_note_id, l.vat_rate
    ), credited AS (
      SELECT invoice_id, SUM(base + CAST(ROUND(base * ROUND(vat_rate * 100) / 10000.0) AS INTEGER) + COALESCE(
               (SELECT vr.cents FROM credit_note_vat_rounding vr WHERE vr.credit_note_id = cn_rate.credit_note_id AND vr.vat_rate = cn_rate.vat_rate), 0)) AS cents
      FROM cn_rate GROUP BY invoice_id
    ), paid AS (
      SELECT invoice_id, SUM(amount_cents) AS cents FROM (${PAYMENT_MOVEMENTS_SQL}) WHERE invoice_id IN (SELECT id FROM picked) GROUP BY invoice_id
    ), money AS (
      SELECT i.id, i.number, i.customer_id, c.name AS customer_name, i.status AS stored_status,
             i.issue_date, i.due_date, i.created_at,
             COALESCE(m.net, 0) AS net_cents, COALESCE(m.vat, 0) AS vat_cents,
             COALESCE(m.net, 0) + COALESCE(m.vat, 0) AS gross_cents,
             CASE WHEN i.status = 'draft' THEN 0 ELSE COALESCE(cr.cents, 0) END AS credited_cents,
             COALESCE(p.cents, 0) AS paid_cents
      FROM picked
      JOIN invoices i ON i.id = picked.id
      JOIN customers c ON c.id = i.customer_id
      LEFT JOIN inv_money m ON m.invoice_id = i.id
      LEFT JOIN credited cr ON cr.invoice_id = i.id
      LEFT JOIN paid p ON p.invoice_id = i.id
    ), owing AS (
      SELECT *, gross_cents - credited_cents AS owed_cents FROM money
    ), derived AS (
      SELECT *,
             CASE WHEN stored_status = 'sent' AND owed_cents > 0 AND paid_cents >= owed_cents THEN 'paid'
                  ELSE stored_status END AS status,
             CASE WHEN paid_cents <= 0 THEN 'unpaid' WHEN paid_cents >= owed_cents THEN 'paid'
                  ELSE 'partially_paid' END AS payment_status,
             CASE WHEN stored_status = 'sent' THEN MAX(0, owed_cents - paid_cents) ELSE 0 END AS open_cents
      FROM owing
    ), listed AS (
      SELECT *, CASE WHEN status = 'sent' AND open_cents > 0 AND due_date IS NOT NULL AND due_date < ?
                     THEN 1 ELSE 0 END AS overdue
      FROM derived
    )
    SELECT * FROM listed
    WHERE (? IS NULL OR status = ?) AND (? = 0 OR overdue = 1)`;
  const params = [
    ...picked.params,
    today,
    status,
    status,
    opts.overdueOnly ? 1 : 0,
  ];
  return { sql, params };
}

/** The ids of the invoices a filter can match, by their stored columns alone. */
function pickedSql(opts: ListOptions, today: string, ids?: number[]): { sql: string; params: unknown[] } {
  if (ids) return { sql: `SELECT id FROM invoices WHERE id IN (${ids.map(() => '?').join(',')})`, params: ids };
  const clauses: string[] = [];
  const params: unknown[] = [];
  const search = opts.search?.trim();
  if (search) {
    clauses.push("(i.number LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')");
    params.push(likeTerm(search), likeTerm(search));
  }
  if (opts.status) {
    clauses.push('i.status = ?');
    // "Paid" is a sent invoice whose payments cover it — derived, never stored.
    params.push(opts.status === 'paid' ? 'sent' : opts.status);
  }
  if (opts.overdueOnly) {
    clauses.push("i.status = 'sent' AND i.due_date < ?");
    params.push(today);
  }
  return {
    sql: `SELECT i.id FROM invoices i JOIN customers c ON c.id = i.customer_id ${clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''}`,
    params,
  };
}

/** Do the stored columns decide the filter, so that no amount is needed to page and count? */
const settledByColumns = (opts: ListOptions): boolean => !opts.overdueOnly && (opts.status === undefined || opts.status === 'draft' || opts.status === 'cancelled');

interface ListedRow extends Omit<InvoiceRow, 'overdue'> {
  stored_status: StoredStatus;
  owed_cents: number;
  overdue: 0 | 1;
}

const LIST_ORDER = 'ORDER BY number IS NULL DESC, number DESC, id DESC';

function fromListed({ stored_status: _s, owed_cents: _o, ...row }: ListedRow): InvoiceRow {
  return { ...row, overdue: row.overdue === 1 };
}

/** Every matching invoice — for the summary, the inbox and dunning, which need them all. */
export function listInvoices(
  db: Database.Database,
  opts: ListOptions = {},
  today = todayIso(),
): InvoiceRow[] {
  const { sql, params } = invoiceListSql(opts, today);
  return (db.prepare(`${sql} ${LIST_ORDER}`).all(...params) as ListedRow[]).map(fromListed);
}

/** One page of the list screen, and how many invoices match in all. */
export function listInvoicesPage(
  db: Database.Database,
  opts: ListOptions,
  page: Page,
  today = todayIso(),
): PageResult<InvoiceRow> {
  if (settledByColumns(opts)) {
    const picked = pickedSql(opts, today);
    const { total } = db.prepare(`SELECT COUNT(*) AS total FROM (${picked.sql})`).get(...picked.params) as { total: number };
    const ids = db
      .prepare(`SELECT id FROM invoices WHERE id IN (${picked.sql}) ${LIST_ORDER} LIMIT ? OFFSET ?`)
      .pluck()
      .all(...picked.params, page.limit, page.offset) as number[];
    const { sql, params } = invoiceListSql(opts, today, ids);
    return { rows: (db.prepare(`${sql} ${LIST_ORDER}`).all(...params) as ListedRow[]).map(fromListed), total };
  }
  // Whether an invoice is paid is known only from its amounts, so those are
  // derived for every candidate — once, for the page and the count together.
  const { sql, params } = invoiceListSql(opts, today);
  const matching = `WITH matching AS MATERIALIZED (${sql})`;
  const rows = db
    .prepare(`${matching} SELECT *, (SELECT COUNT(*) FROM matching) AS total FROM matching ${LIST_ORDER} LIMIT ? OFFSET ?`)
    .all(...params, page.limit, page.offset) as (ListedRow & { total: number })[];
  // Past the last page there is no row to carry the count.
  const total = rows[0]?.total ?? (page.offset === 0 ? 0 : (db.prepare(`SELECT COUNT(*) AS total FROM (${sql})`).get(...params) as { total: number }).total);
  return { rows: rows.map(({ total: _t, ...row }) => fromListed(row)), total };
}

/** An invoice's payments, each with what was taken back of it. */
export function paymentsOf(db: Database.Database, invoiceId: number): Payment[] {
  const payments = db
    .prepare('SELECT id, invoice_id, date, amount_cents, note, created_at, external_ref, actor FROM payments WHERE invoice_id = ? ORDER BY date, id')
    .all(invoiceId) as Omit<Payment, 'reversals'>[];
  const reversals = db
    .prepare('SELECT r.* FROM payment_reversals r JOIN payments p ON p.id = r.payment_id WHERE p.invoice_id = ? ORDER BY r.id')
    .all(invoiceId) as PaymentReversal[];
  return payments.map((p) => ({ ...p, reversals: reversals.filter((r) => r.payment_id === p.id) }));
}

export function invoiceDetail(
  db: Database.Database,
  id: number,
  today = todayIso(),
): InvoiceDetail {
  const invoice = getInvoice(db, id);
  const { row, lines } = toRow(db, invoice, today);
  const totals = computeTotals(lines, roundingOf(invoice));
  const payments = paymentsOf(db, id);
  return {
    ...row,
    payment_terms_days: invoice.payment_terms_days,
    note: invoice.note,
    buyer_reference: invoice.buyer_reference,
    delivery_date: invoice.delivery_date,
    period_start: invoice.period_start,
    period_end: invoice.period_end,
    tax_exemption_category: invoice.tax_exemption_category,
    tax_exemption_reason: invoice.tax_exemption_reason,
    parties_frozen: invoice.seller_snapshot !== null && invoice.buyer_snapshot !== null,
    line_rounding: roundingOf(invoice),
    cancelled_at: invoice.cancelled_at,
    cancelled_on: invoice.cancelled_on,
    cancellation_reason: invoice.cancellation_reason,
    cancelled_by: invoice.cancelled_by,
    language: invoice.language,
    lines,
    vat_breakdown: totals.by_rate,
    payments,
    origin_reference: invoice.origin_offer_number,
    // Derived: earlier invoices for the same offer or delivery that no longer stand.
    replaces:
      invoice.origin_offer_number === null
        ? []
        : (db
            .prepare("SELECT id, number FROM invoices WHERE origin_offer_number = ? AND status = 'cancelled' AND id < ? ORDER BY id")
            .all(invoice.origin_offer_number, id) as { id: number; number: string }[]),
    credit_notes: invoice.status === 'draft' ? [] : creditNotesOf(db, id),
    creditable: invoice.status === 'sent' ? creditableByRate(db, id) : [],
  };
}

export interface LineInput {
  description: string;
  quantity: number;
  /** C62 when not given — what a line was before units existed. */
  unit?: UnitCode;
  unitPriceCents: number;
  vatRate: number;
}

export interface DraftInput {
  customerId: number;
  paymentTermsDays: number;
  note: string | null;
  lines: LineInput[];
  createdAt?: string;
  /** E-invoice fields — optional so every existing caller keeps working. */
  buyerReference?: string | null;
  deliveryDate?: string | null;
  /** The service period, both or neither — a recurring run fills it with its own. */
  periodStart?: string | null;
  periodEnd?: string | null;
  taxExemptionCategory?: TaxExemptionCategory | null;
  taxExemptionReason?: string | null;
}

function writeLines(db: Database.Database, invoiceId: number, lines: LineInput[]): void {
  const insert = db.prepare(
    `INSERT INTO invoice_lines (invoice_id, position, description, quantity, unit, unit_price_cents, vat_rate)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((line, i) => {
    insert.run(invoiceId, i + 1, line.description, line.quantity, line.unit ?? DEFAULT_UNIT, line.unitPriceCents, line.vatRate);
  });
}

/** Create a draft. Drafts have NO number — numbering happens at finalization. */
export function createDraft(db: Database.Database, input: DraftInput): number {
  getCustomer(db, input.customerId);
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO invoices (customer_id, status, payment_terms_days, note, created_at,
                               buyer_reference, delivery_date, period_start, period_end,
                               tax_exemption_category, tax_exemption_reason)
         VALUES (?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.customerId,
        input.paymentTermsDays,
        input.note,
        input.createdAt ?? nowIso(),
        input.buyerReference ?? null,
        input.deliveryDate ?? null,
        input.periodStart ?? null,
        input.periodEnd ?? null,
        input.taxExemptionCategory ?? null,
        input.taxExemptionReason ?? null,
      );
    const invoiceId = Number(info.lastInsertRowid);
    writeLines(db, invoiceId, input.lines);
    return invoiceId;
  })();
}

/** Replace a draft's fields and lines. Sent invoices are immutable → 409. */
export function updateDraft(db: Database.Database, id: number, input: DraftInput): void {
  const invoice = getInvoice(db, id);
  if (invoice.status !== 'draft') {
    throw new DomainError(
      409,
      `Sent invoices are immutable — cancel ${invoice.number} and issue a new invoice instead`,
    );
  }
  getCustomer(db, input.customerId);
  db.transaction(() => {
    db.prepare(
      `UPDATE invoices SET customer_id = ?, payment_terms_days = ?, note = ?, buyer_reference = ?,
         delivery_date = ?, period_start = ?, period_end = ?, tax_exemption_category = ?, tax_exemption_reason = ?
       WHERE id = ?`,
    ).run(
      input.customerId,
      input.paymentTermsDays,
      input.note,
      input.buyerReference ?? null,
      input.deliveryDate ?? null,
      input.periodStart ?? null,
      input.periodEnd ?? null,
      input.taxExemptionCategory ?? null,
      input.taxExemptionReason ?? null,
      id,
    );
    db.prepare('DELETE FROM invoice_lines WHERE invoice_id = ?').run(id);
    writeLines(db, id, input.lines);
  })();
}

/** Drafts can be deleted (they have no number, so no gap). Anything else → 409. */
export function deleteDraft(db: Database.Database, id: number, actor = 'system'): void {
  const invoice = getInvoice(db, id);
  if (invoice.status !== 'draft') {
    throw new DomainError(
      409,
      `Only drafts can be deleted — ${invoice.number} keeps its number (cancel it instead)`,
    );
  }
  db.transaction(() => {
    reportReleased(db, id, actor);
    db.prepare('DELETE FROM invoices WHERE id = ?').run(id);
  })();
}

/** The states a refusal names; the screen has a word for each. */
const INVOICE_STATES: Record<InvoiceStatus, string> = { draft: msg('draft'), sent: msg('sent'), paid: msg('paid'), cancelled: msg('cancelled') };

/**
 * Everything that can refuse a finalization, without drawing a number.
 * The API runs it BEFORE asking PS-10 for one: a number drawn there is gone
 * whether it is used or not, so a refusal after the draw would leave a gap in
 * a sequence the law wants gapless. finalizeInvoice runs it again, after the
 * draw, because the draft may have changed while the request waited.
 */
export function assertFinalizable(db: Database.Database, id: number): InvoiceStoredRow {
  const invoice = getInvoice(db, id);
  if (invoice.status !== 'draft') {
    const status = INVOICE_STATES[invoice.status];
    throw new DomainError(409, `Only drafts can be finalized (status: ${status})`);
  }
  const lineCount = db
    .prepare('SELECT COUNT(*) AS c FROM invoice_lines WHERE invoice_id = ?')
    .get(id) as { c: number };
  if (lineCount.c === 0) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'lines', message: 'An invoice needs at least one line item before it can be sent' },
    ]);
  }
  // The amounts are computed from the four decimals the e-invoice states; a
  // draft saved before quantities were limited to them may hold more, and
  // would otherwise be issued with figures nobody can recompute.
  const quantities = db
    .prepare('SELECT quantity FROM invoice_lines WHERE invoice_id = ? ORDER BY position, id')
    .all(id) as { quantity: number }[];
  const imprecise = quantities.flatMap((l, i) =>
    fitsQuantityDecimals(l.quantity)
      ? []
      : [{ field: `lines[${i}].quantity`, message: `Quantity has more than ${QUANTITY_DECIMALS} decimal places` }],
  );
  if (imprecise.length > 0) throw new DomainError(422, 'Validation failed', imprecise);

  // Why a line carries no VAT is part of the invoice, not of its e-invoice
  // format (§ 14 Abs. 4 Nr. 8, § 14a Abs. 5 UStG; § 11 Abs. 1 Z 3 lit. e,
  // Abs. 1a UStG-AT) — and without it no bookkeeping export can place the
  // amount, for good: an issued invoice does not change.
  const untaxed = db.prepare('SELECT 1 FROM invoice_lines WHERE invoice_id = ? AND vat_rate = 0').get(id) !== undefined;
  if (untaxed && invoice.tax_exemption_category === null) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'tax_exemption_category', message: 'The invoice has 0 % lines — say why no VAT is charged (exempt, reverse charge, intra-EU supply, export …)' },
    ]);
  }
  if (untaxed && invoice.tax_exemption_category === 'E' && (invoice.tax_exemption_reason ?? '').trim() === '') {
    throw new DomainError(422, 'Validation failed', [
      { field: 'tax_exemption_reason', message: 'An exempt invoice names the legal ground, e.g. "Steuerfrei nach § 4 Nr. 14 UStG" or the Kleinunternehmer note' },
    ]);
  }

  return invoice;
}

/** Whether an invoice already carries this number — PS-10's answer is checked before it is used. */
export function numberTaken(db: Database.Database, number: string): boolean {
  return db.prepare('SELECT 1 FROM invoices WHERE number = ?').get(number) !== undefined;
}

/**
 * The highest INV-<year>-<n> given so far, whoever counted: this module's own
 * counter or PS-10. Whichever of the two counts next goes on after it, so
 * wiring PS-10 in (or out) in the middle of a year issues no number twice.
 */
export function highestNumberOf(db: Database.Database, year: number): number {
  const prefix = `INV-${year}-`;
  const issued = db
    .prepare(`SELECT MAX(CAST(substr(number, ?) AS INTEGER)) AS n FROM invoices WHERE number GLOB ? AND number NOT GLOB ?`)
    .get(prefix.length + 1, `${prefix}[0-9]*`, `${prefix}*[^0-9]*`) as { n: number | null };
  const counter = db.prepare('SELECT last_seq FROM invoice_counters WHERE year = ?').get(year) as { last_seq: number } | undefined;
  return Math.max(issued.n ?? 0, counter?.last_seq ?? 0);
}

/**
 * An issued invoice cannot be changed, so a slip in its date — 2035, 1999 —
 * would sit in the wrong VAT period for good, in a number range of its own.
 * A future date is refused; one before the last invoice's, or more than a
 * year back, needs to be meant: numbers and dates would run apart.
 */
export function assertIssueDate(db: Database.Database, date: string, backdatingConfirmed: boolean, today = todayIso()): void {
  if (date > today) {
    throw new DomainError(422, 'Validation failed', [{ field: 'issue_date', message: `An invoice cannot be dated in the future (today is ${today})` }]);
  }
  if (backdatingConfirmed) return;
  const last = db.prepare("SELECT number, issue_date FROM invoices WHERE status <> 'draft' ORDER BY issue_date DESC, id DESC LIMIT 1").get() as
    | { number: string; issue_date: string }
    | undefined;
  if (last && date < last.issue_date) {
    throw new DomainError(409, `Date this invoice ${date}? ${last.number} is already dated ${last.issue_date}; an earlier date puts numbers and dates out of order. Send confirm_backdated: true if the date is right.`);
  }
  if (date < addDays(today, -365)) {
    throw new DomainError(409, `Date this invoice ${date}? It is more than a year ago. Send confirm_backdated: true if the date is right.`);
  }
}

/**
 * Finalize ("send") a draft: assign the next gapless sequential number
 * for the issue year and flip to `sent` — atomically, in ONE transaction.
 * The per-year counter row is the single source of numbers; because the
 * read-increment-assign happens inside a SQLite transaction (and
 * better-sqlite3 serializes writes), two finalizations can never draw
 * the same number and no number is ever skipped.
 */
export function finalizeInvoice(
  db: Database.Database,
  id: number,
  issueDate?: string,
  numberOverride?: string,
  /**
   * Freezes the seller and the buyer into the invoice in the same transaction
   * that numbers it (server/einvoice-data.ts). Optional so tests that only care
   * about numbering can leave it out; the API always passes it.
   */
  freeze?: (invoiceId: number) => void,
): { number: string; issue_date: string; due_date: string } {
  const invoice = assertFinalizable(db, id);
  const issue = issueDate ?? todayIso();
  // The rate is the one of the day the goods were supplied, not of the invoice.
  const supplied = invoice.delivery_date ?? invoice.period_end ?? issue;
  if (supplied < AT_FOOD_RATE.from && db.prepare('SELECT 1 FROM invoice_lines WHERE invoice_id = ? AND vat_rate = ?').get(id, AT_FOOD_RATE.rate)) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'delivery_date', message: `${AT_FOOD_RATE.rate} % VAT applies to supplies from ${AT_FOOD_RATE.from} on; this one was supplied on ${supplied}` },
    ]);
  }
  const year = Number(issue.slice(0, 4));
  const due = addDays(issue, invoice.payment_terms_days);

  return db.transaction(() => {
    // A caller-supplied number (e.g. from PS-10 Number) wins; otherwise the
    // local gapless per-year counter assigns it.
    let number: string;
    if (numberOverride) {
      if (numberTaken(db, numberOverride)) throw new DomainError(409, `Number ${numberOverride} is already on another invoice — nothing was issued`);
      number = numberOverride;
    } else {
      const seq = highestNumberOf(db, year) + 1;
      db.prepare(
        `INSERT INTO invoice_counters (year, last_seq) VALUES (?, ?)
         ON CONFLICT (year) DO UPDATE SET last_seq = excluded.last_seq`,
      ).run(year, seq);
      number = `INV-${year}-${String(seq).padStart(4, '0')}`;
    }
    db.prepare(
      "UPDATE invoices SET number = ?, status = 'sent', issue_date = ?, due_date = ?, line_rounding = ?, language = ? WHERE id = ?",
    ).run(number, issue, due, LINE_ROUNDING, houseLanguage(), id);
    freeze?.(id);
    return { number, issue_date: issue, due_date: due };
  })();
}

/**
 * Cancel a sent invoice. The number is kept forever — a cancellation is
 * a status plus an audit trail (timestamp + reason), never a deletion.
 * Corrections happen by issuing a new invoice.
 */
export function cancelInvoice(
  db: Database.Database,
  id: number,
  reason: string,
  cancelledAt?: string,
  /** The person cancelling (rule 4); optional only for seed data and old tests. */
  cancelledBy?: string,
): void {
  const invoice = getInvoice(db, id);
  if (invoice.status === 'draft') {
    throw new DomainError(409, 'Drafts have no number to keep — delete the draft instead');
  }
  if (invoice.status === 'cancelled') {
    throw new DomainError(409, `${invoice.number} is already cancelled`);
  }
  // A cancellation reverses the whole invoice; on top of a credit note it
  // would take the credited part back twice.
  const notes = creditNotesOf(db, id);
  if (notes.length > 0) {
    throw new DomainError(
      409,
      `${invoice.number} is partly credited (${notes.map((n) => n.number).join(', ')}) — credit the rest with another credit note instead of cancelling`,
    );
  }
  const at = cancelledAt ?? nowIso();
  db.transaction(() => {
    db.prepare(
      "UPDATE invoices SET status = 'cancelled', cancelled_at = ?, cancelled_on = ?, cancellation_reason = ?, cancelled_by = ? WHERE id = ?",
    ).run(at, businessDate(new Date(at)), reason, cancelledBy ?? null, id);
    reportReleased(db, id, cancelledBy ?? 'system');
  })();
}

export interface PaymentInput {
  date: string;
  amountCents: number;
  note: string | null;
  createdAt?: string;
  /**
   * A bank booking's identity, when this payment came from one.
   *
   * Null for a payment typed in by hand — which is every payment in a
   * standalone deployment. When set, the UNIQUE index makes recording the
   * same arrival twice impossible rather than merely unlikely.
   */
  externalRef?: string | null;
  /** The person who recorded or confirmed it (rule 4). */
  actor?: string | null;
}

/**
 * Record a payment against a sent invoice. The overpayment check and the
 * insert share one transaction, so the sum of payments can never exceed
 * the (derived) gross total.
 */
export function recordPayment(db: Database.Database, id: number, input: PaymentInput): number {
  const invoice = getInvoice(db, id);
  if (invoice.status === 'draft') {
    throw new DomainError(409, 'Drafts cannot receive payments — send the invoice first');
  }
  if (invoice.status === 'cancelled') {
    throw new DomainError(409, `${invoice.number} is cancelled and cannot receive payments`);
  }

  return db.transaction(() => {
    const gross = owedCents(invoiceTotals(db, id).gross_cents, creditedCents(db, id));
    const open = gross - paidCents(db, id);
    if (input.amountCents > open) {
      throw new DomainError(422, 'Validation failed', [
        {
          field: 'amount_cents',
          message: `Payment exceeds the open amount (${open} cents open of ${gross} owed)`,
        },
      ]);
    }
    const info = db
      .prepare(
        'INSERT INTO payments (invoice_id, date, amount_cents, note, created_at, external_ref, actor, attempt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        input.date,
        input.amountCents,
        input.note,
        input.createdAt ?? nowIso(),
        input.externalRef ?? null,
        input.actor ?? null,
        input.externalRef ? correctedAway(db, id, input.externalRef) : 0,
      );
    return Number(info.lastInsertRowid);
  })();
}

/** How many payments of this invoice from one booking were corrected away in full. */
function correctedAway(db: Database.Database, invoiceId: number, externalRef: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM payments p
       WHERE p.invoice_id = ? AND p.external_ref = ?
         AND p.amount_cents = (SELECT SUM(r.amount_cents) FROM payment_reversals r WHERE r.payment_id = p.id AND r.kind = 'correction')`,
    )
    .get(invoiceId, externalRef) as { n: number };
  return row.n;
}

export interface ReversalInput {
  kind: PaymentReversalKind;
  date: string;
  /** Everything not yet taken back when left out. */
  amountCents: number | null;
  reason: string;
  /** The person taking it back (rule 4). */
  actor: string;
}

/**
 * Take a payment back, in part or in full: a row beside it, never a change to
 * it. Allowed on a cancelled invoice too — that is where a payment most often
 * goes back — and the open amount, the dunning and the ledger follow by
 * themselves, because all of them are derived.
 */
export function reversePayment(db: Database.Database, invoiceId: number, paymentId: number, input: ReversalInput): number {
  getInvoice(db, invoiceId);
  return db.transaction(() => {
    const payment = paymentsOf(db, invoiceId).find((p) => p.id === paymentId);
    if (!payment) throw new DomainError(404, 'Payment not found');
    const left = payment.amount_cents - payment.reversals.reduce((sum, r) => sum + r.amount_cents, 0);
    if (left === 0) throw new DomainError(409, 'This payment is already taken back in full');
    const amount = input.amountCents ?? left;
    const errors: { field: string; message: string }[] = [];
    if (amount > left) errors.push({ field: 'amount_cents', message: `Only ${left} cents of this payment are left to take back` });
    if (input.date < payment.date) errors.push({ field: 'date', message: `Not before the payment itself (${payment.date})` });
    if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);
    const info = db
      .prepare('INSERT INTO payment_reversals (payment_id, kind, date, amount_cents, reason, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(paymentId, input.kind, input.date, amount, input.reason, input.actor, nowIso());
    return Number(info.lastInsertRowid);
  })();
}

/**
 * Customer statement: invoices, cancellations, credit notes and payments in
 * chronological order with a running balance. The final balance always
 * equals total invoiced (finalized, non-cancelled) minus credited minus paid —
 * the test suite proves it.
 */
export function customerLedger(db: Database.Database, customerId: number): Ledger {
  const customer = getCustomer(db, customerId);
  const invoices = db
    .prepare("SELECT * FROM invoices WHERE customer_id = ? AND status != 'draft'")
    .all(customerId) as InvoiceStoredRow[];

  const entries: (Omit<LedgerEntry, 'balance_cents'> & { seq: number })[] = [];
  let seq = 0;
  let invoiced = 0;
  let credited = 0;
  let paid = 0;

  for (const invoice of invoices) {
    const gross = invoiceTotals(db, invoice.id).gross_cents;
    entries.push({
      date: invoice.issue_date!,
      type: 'invoice',
      invoice_id: invoice.id,
      number: invoice.number!,
      amount_cents: gross,
      seq: seq++,
    });
    if (invoice.status === 'cancelled') {
      entries.push({
        date: invoice.cancelled_on!,
        type: 'cancellation',
        invoice_id: invoice.id,
        number: invoice.number!,
        amount_cents: -gross,
        seq: seq++,
      });
    } else {
      invoiced += gross;
    }
    for (const note of creditNotesOf(db, invoice.id)) {
      entries.push({
        date: note.issue_date,
        type: 'credit_note',
        invoice_id: invoice.id,
        number: note.number,
        amount_cents: -note.gross_cents,
        seq: seq++,
      });
      credited += note.gross_cents;
    }
    for (const payment of paymentsOf(db, invoice.id)) {
      entries.push({
        date: payment.date,
        type: 'payment',
        invoice_id: invoice.id,
        number: invoice.number!,
        amount_cents: -payment.amount_cents,
        seq: seq++,
      });
      paid += payment.amount_cents;
      for (const reversal of payment.reversals) {
        entries.push({
          date: reversal.date,
          type: 'payment_reversal',
          invoice_id: invoice.id,
          number: invoice.number!,
          amount_cents: reversal.amount_cents,
          seq: seq++,
        });
        paid -= reversal.amount_cents;
      }
    }
  }

  entries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.seq - b.seq));

  let balance = 0;
  const withBalance: LedgerEntry[] = entries.map(({ seq: _seq, ...entry }) => {
    balance += entry.amount_cents;
    return { ...entry, balance_cents: balance };
  });

  return {
    customer,
    entries: withBalance,
    invoiced_cents: invoiced,
    credited_cents: credited,
    paid_cents: paid,
    balance_cents: invoiced - credited - paid,
  };
}
