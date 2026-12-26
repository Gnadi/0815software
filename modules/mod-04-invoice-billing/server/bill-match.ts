import type Database from 'better-sqlite3';
import type { BillMatch, BillMatchCheck, BillMatchRelease, MatchVerdict } from '../shared/types.js';
import { msg } from '../shared/i18n.js';
import { DomainError } from './invoices.js';
import { OfferFetchError, type InvoicedLine, type PlatformHooks } from './platform.js';

/**
 * The three-way match, the paying side: a bill naming a MOD-06 purchase order
 * is paid only when MOD-06 says what was ordered and received covers it.
 *
 * - **MOD-06 decides.** It knows what was ordered, at which price, and what
 *   arrived. This module sends the net amount invoiced against the PO so far —
 *   this bill, the ones before it, and any later one already paid or in a
 *   payment run; cancelled ones never — so a second partial invoice is judged
 *   with the first, and a later open bill does not hold an earlier one. Money
 *   that has left counts whichever came first: otherwise the first bill,
 *   raised after the second was paid, would pay the order twice.
 * - **Every answer is kept** (`bill_match_checks`), append-only. A failed
 *   call is kept too but decides nothing: the last real answer stands, so an
 *   outage of MOD-06 neither pays a held bill nor holds a matched one.
 * - **Held bills are refused by the payment run** (`createPaymentRun`), the
 *   one place money leaves. A manager may release a held verdict with a
 *   reason (`bill_match_releases`); the release covers that verdict only.
 * - **Line by line**, when the bill has the supplier's lines: they go along
 *   with the lines of the earlier bills on the PO, and MOD-06 matches each
 *   to a PO line. A line it counts as an issue — more than arrived or was
 *   ordered, above the PO price, a sizeable line not on the PO — holds the
 *   bill even when the amount matched: the same money can be the wrong goods.
 * - **The order must be the creditor's.** A bill of somebody else naming a
 *   real, delivered order is held. The two modules know a supplier by name
 *   only (`sameCompany`); where they write it differently, one release says it
 *   is the same company, and later bills of that creditor are not held for it.
 * - **Opt-in.** Without PROCUREMENT_URL nothing is asked and nothing held;
 *   the purchase order number is then a reference like any other.
 */

interface CheckRow extends BillMatchCheck {
  bill_id: number;
  creditor_id: number | null;
}

/** The bills of a PO that count towards `@id`'s verdict (see the header). */
const COUNTED = `b.po_number = @po AND b.cancelled_at IS NULL
  AND (b.id <= @id OR b.paid_at IS NOT NULL OR EXISTS (SELECT 1 FROM payment_run_items i WHERE i.bill_id = b.id AND i.active = 1))`;

const LEGAL_FORMS = /\b(?:gmbh|mbh|ag|se|kgaa|kg|ohg|gbr|ug|haftungsbeschraenkt|eu|ek|og|sarl|sa|sas|srl|spa|bv|nv|ltd|limited|llc|inc|plc|co|und|and|cie)\b/g;

/** A company name without what two people typing it write differently. */
function plainName(name: string): string {
  return name
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/[\u0300-\u036f.]/g, '') // accents; e.U. → eu, m.b.H. → mbh
    .replace(/gesellschaft mbh/g, 'gmbh')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\be ([uk])\b/g, 'e$1') // e. U., e. K.
    .trim();
}

/**
 * Whether two names are the same company as far as writing goes. A legal form
 * left out is no difference; two different ones are (the Müller GmbH is not
 * the Müller KG).
 */
export function sameCompany(a: string, b: string): boolean {
  const [x, y] = [plainName(a), plainName(b)];
  if (x === y) return true;
  const stem = (name: string): string => name.replace(LEGAL_FORMS, ' ').replace(/\s+/g, ' ').trim();
  const [sx, sy] = [stem(x), stem(y)];
  return sx !== '' && sx === sy && (sx === x || sy === y);
}

/** What has been invoiced against the bill's PO so far, net — which bills count, see the header. */
export function invoicedSoFar(db: Database.Database, billId: number): number {
  const bill = db.prepare('SELECT po_number FROM bills WHERE id = ?').get(billId) as { po_number: string | null } | undefined;
  if (!bill?.po_number) return 0;
  return (
    db
      .prepare(`SELECT COALESCE(SUM(b.net_cents), 0) AS n FROM bills b WHERE ${COUNTED}`)
      .get({ po: bill.po_number, id: billId }) as { n: number }
  ).n;
}

/**
 * The lines invoiced against the bill's PO so far, of the same bills as
 * `invoicedSoFar`. Empty when this bill has
 * none: then only the amount is matched.
 */
export function invoicedLinesSoFar(db: Database.Database, billId: number): InvoicedLine[] {
  const bill = db.prepare('SELECT po_number FROM bills WHERE id = ?').get(billId) as { po_number: string | null } | undefined;
  if (!bill?.po_number) return [];
  const own = db.prepare('SELECT COUNT(*) AS n FROM bill_lines WHERE bill_id = ?').get(billId) as { n: number };
  if (own.n === 0) return [];
  return db
    .prepare(
      `SELECT l.item_id, l.description, l.quantity, l.net_cents FROM bill_lines l JOIN bills b ON b.id = l.bill_id
        WHERE ${COUNTED} ORDER BY b.id, l.position`,
    )
    .all({ po: bill.po_number, id: billId }) as InvoicedLine[];
}

/** Where the match stands — derived from the bill, its checks and releases. */
export function billMatch(db: Database.Database, bill: { id: number; po_number: string | null }): BillMatch {
  return billMatches(db, [bill]).get(bill.id)!;
}

/**
 * `billMatch` for a whole page of bills in two queries, not two per bill:
 * the list screen shows every bill's match state.
 */
export function billMatches(db: Database.Database, bills: { id: number; po_number: string | null }[]): Map<number, BillMatch> {
  const linked = bills.filter((b) => b.po_number).map((b) => b.id);
  const checks = new Map<number, CheckRow[]>();
  const releases = new Map<string, BillMatchRelease>();
  if (linked.length > 0) {
    const marks = linked.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT * FROM bill_match_checks WHERE bill_id IN (${marks}) ORDER BY id`)
      .all(...linked) as (Omit<CheckRow, 'lines'> & { lines: string })[];
    for (const r of rows) {
      const list = checks.get(r.bill_id) ?? [];
      list.push({ ...r, lines: JSON.parse(r.lines) as CheckRow['lines'] });
      checks.set(r.bill_id, list);
    }
    // Newest first, so the first one seen per (bill, check) is the one that counts.
    const rels = db
      .prepare(`SELECT bill_id, check_id, reason, actor, at FROM bill_match_releases WHERE bill_id IN (${marks}) ORDER BY id DESC`)
      .all(...linked) as (BillMatchRelease & { bill_id: number })[];
    for (const { bill_id, ...release } of rels) {
      const key = `${bill_id}:${release.check_id}`;
      if (!releases.has(key)) releases.set(key, release);
    }
  }
  const out = new Map<number, BillMatch>();
  for (const bill of bills) {
    out.set(bill.id, matchOf(bill, checks.get(bill.id) ?? [], (checkId) => releases.get(`${bill.id}:${checkId}`) ?? null));
  }
  return out;
}

function matchOf(
  bill: { po_number: string | null },
  checks: CheckRow[],
  releaseOf: (checkId: number) => BillMatchRelease | null,
): BillMatch {
  if (!bill.po_number) return { state: 'not_linked', check: null, last_error: null, release: null };
  const answers = checks.filter((c) => c.result !== 'error');
  const latest = answers.at(-1) ?? null;
  const lastError = checks.at(-1)?.result === 'error' ? checks.at(-1)! : null;
  const strip = (c: CheckRow | null): BillMatchCheck | null => {
    if (!c) return null;
    const { bill_id: _b, creditor_id: _c, ...check } = c;
    return check;
  };
  if (!latest) return { state: 'not_checked', check: null, last_error: strip(lastError), release: null };
  const release = releaseOf(latest.id);
  const state = latest.result === 'matched' && latest.line_issues === 0 && latest.supplier_differs === 0 ? 'matched' : release ? 'released' : 'held';
  return { state, check: strip(latest), last_error: strip(lastError), release };
}

/**
 * Whether the order is somebody else's than the bill's creditor. Once a
 * manager has released a bill of this creditor for this supplier's order, the
 * two names are known to be one company.
 */
function differs(db: Database.Database, creditor: { id: number; name: string }, supplier: string | null): boolean {
  if (!supplier || sameCompany(creditor.name, supplier)) return false;
  return !db
    .prepare(
      `SELECT 1 FROM bill_match_releases r JOIN bill_match_checks c ON c.id = r.check_id
        WHERE c.creditor_id = ? AND c.supplier_name = ? AND c.supplier_differs = 1`,
    )
    .get(creditor.id, supplier);
}

/**
 * What MOD-06 answers (its server/receiving.ts). Kept on the check as it came;
 * the Bills screen takes it apart (`saidMatch`, src/server-texts.ts) and knows
 * the sentences by these.
 */
export const MATCH_ANSWERS = [
  msg('{number} has not been ordered ({status}) — nothing is owed on it'),
  msg('{invoiced} invoiced against {received} received'),
  msg('{invoiced} invoiced but only {received} received so far — pay once the goods have arrived'),
  msg('{invoiced} invoiced against {ordered} ordered'),
  msg('{name}: not on {number}'),
  msg('{name}: not on {number} — {net} is more than the {cap} a line may add'),
  msg('{name}: {quantity} invoiced, {ordered} ordered (PO line {position})'),
  msg('{name}: {quantity} invoiced, {received} received so far (PO line {position})'),
  msg('{name}: {price} a unit invoiced, {ordered} on the PO (PO line {position})'),
];

function record(db: Database.Database, billId: number, invoiced: number, actor: string, verdict: MatchVerdict | { result: 'unknown_po' | 'error'; message: string }): void {
  const v = verdict as Partial<MatchVerdict>;
  const lines = v.lines ?? [];
  const creditor = db.prepare('SELECT c.id, c.name FROM bills b JOIN creditors c ON c.id = b.creditor_id WHERE b.id = ?').get(billId) as { id: number; name: string };
  const supplier = typeof v.supplier_name === 'string' && v.supplier_name.trim() !== '' ? v.supplier_name.trim() : null;
  const other = differs(db, creditor, supplier);
  db.prepare(
    `INSERT INTO bill_match_checks (bill_id, result, message, ordered_cents, received_cents, invoiced_cents, tolerance_cents, supplier_name, creditor_id, supplier_differs, line_issues, lines, actor, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    billId,
    verdict.result,
    other ? `${msg(`The order is ${supplier}'s, the bill would pay ${creditor.name}`)} · ${verdict.message}` : verdict.message,
    v.ordered_cents ?? null,
    v.received_cents ?? null,
    invoiced,
    v.tolerance_cents ?? null,
    supplier,
    creditor.id,
    other ? 1 : 0,
    // Counted here from the verdicts, so an answer that miscounts cannot release a line.
    lines.filter((l) => l.issue).length,
    JSON.stringify(lines),
    actor,
    new Date().toISOString(),
  );
}

/**
 * Ask MOD-06 about one bill and keep the answer. Best-effort: when MOD-06
 * cannot be reached the attempt is recorded and the last answer stands.
 * Does nothing for a bill without a PO, a paid or cancelled one, or when
 * MOD-06 is not configured.
 */
export async function checkBill(db: Database.Database, platform: PlatformHooks, billId: number, actor: string): Promise<void> {
  const bill = db.prepare('SELECT po_number, paid_at, cancelled_at FROM bills WHERE id = ?').get(billId) as
    | { po_number: string | null; paid_at: string | null; cancelled_at: string | null }
    | undefined;
  if (!bill?.po_number || bill.paid_at || bill.cancelled_at || !platform.procurementConfigured || !platform.matchInvoice) return;
  const invoiced = invoicedSoFar(db, billId);
  try {
    record(db, billId, invoiced, actor, await platform.matchInvoice(bill.po_number, invoiced, invoicedLinesSoFar(db, billId)));
  } catch (err) {
    if (err instanceof OfferFetchError && err.status === 404) {
      record(db, billId, invoiced, actor, { result: 'unknown_po', message: `MOD-06 has no purchase order ${bill.po_number}` });
    } else {
      record(db, billId, invoiced, actor, { result: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  }
}

/** Release a held verdict, with the reason. Only the verdict it answers. */
export function releaseMatch(db: Database.Database, billId: number, reason: string, actor: string): void {
  const bill = db.prepare('SELECT id, po_number FROM bills WHERE id = ?').get(billId) as { id: number; po_number: string | null } | undefined;
  if (!bill) throw new DomainError(404, 'Bill not found');
  const match = billMatch(db, bill);
  if (match.state !== 'held') {
    throw new DomainError(409, match.state === 'not_checked' ? 'There is no verdict to release yet — check the match first' : `Nothing to release: the match is ${match.state.replace('_', ' ')}`);
  }
  db.prepare('INSERT INTO bill_match_releases (bill_id, check_id, reason, actor, at) VALUES (?, ?, ?, ?, ?)').run(billId, match.check!.id, reason, actor, new Date().toISOString());
}
