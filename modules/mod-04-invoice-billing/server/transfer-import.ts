import type Database from 'better-sqlite3';
import { createDraft, DomainError, getCustomer, nowIso } from './invoices.js';
import { isAnotherCompany } from './party-links.js';
import { validateTransfer, type DocumentTransfer, type TransferKind, type TransferLine } from '../shared/transfer.js';
import { VAT_RATES } from '../shared/vat.js';
import { reportBilled, sourceOf } from './source-reports.js';
import { fitsQuantityDecimals, fmtEur, LINE_ROUNDING, lineNetCents } from '../shared/money.js';

export const MODULE_ID = 'mod-04-invoice-billing';

export interface ImportContext {
  /** PS-11 party id, when the master service resolved one for this customer. */
  partyId?: number | null;
  paymentTermsDays?: number;
  createdAt?: string;
  /**
   * What this import bills: an accepted offer (MOD-13, the default) or a
   * delivery note (MOD-17). Each route names the one its source sends, so a
   * transfer of the other kind from the wrong source is refused, not billed.
   */
  kind?: Exclude<TransferKind, 'deal'>;
  /** The person billing it (rule 4) — what the source module records. */
  actor?: string;
}

export interface ImportResult {
  invoiceId: number;
  customerId: number;
  /** True when an earlier import of the same origin already produced it. */
  replayed: boolean;
}

interface CustomerRow {
  id: number;
  name: string;
  email: string | null;
  vat_id: string | null;
  address: string | null;
  party_id: number | null;
}

/**
 * This module's invoice lines carry no per-line discount, so a discounted
 * transfer line is folded into a single-quantity line at its exact net amount
 * and the arithmetic is spelled out in the description. That keeps the money
 * bit-exact — which is the property both modules advertise — at the cost of
 * some presentation detail, rather than re-rounding and being a cent out.
 *
 * An undiscounted line is folded the same way when this module would not
 * arrive at the source's net. The transfer contract rounds like an invoice
 * (`transferLineNet`, in integers, half up), so that is a safety net rather
 * than an expected path; the line that does take it is one whose quantity has
 * more than four decimals, which an invoice does not take.
 */
function toInvoiceLine(line: TransferLine): {
  description: string;
  quantity: number;
  unitPriceCents: number;
  vatRate: number;
} {
  if (line.discount_percent === 0 && fitsQuantityDecimals(line.quantity) && lineNetCents(line, LINE_ROUNDING) === line.net_cents) {
    return {
      description: line.description,
      quantity: line.quantity,
      unitPriceCents: line.unit_price_cents,
      vatRate: line.vat_rate,
    };
  }
  const detail = `${line.quantity} × ${fmtEur(line.unit_price_cents)}${line.discount_percent === 0 ? '' : ` − ${line.discount_percent}%`}`;
  return {
    description: `${line.description} (${detail})`,
    quantity: 1,
    unitPriceCents: line.net_cents,
    vatRate: line.vat_rate,
  };
}

/**
 * Find or create the local customer row for a transfer's party.
 *
 * When PS-11 resolved a party id, that id is the identity — the local row is
 * just this module's handle on it, so a second import of the same party reuses
 * the row no matter what the name says. Without PS-11 the module falls back to
 * its own matching (VAT id, then email, then name), which is the standalone
 * behaviour and is why this works with no platform at all.
 */
export function resolveLocalCustomer(
  db: Database.Database,
  transfer: DocumentTransfer,
  partyId: number | null,
): number {
  const party = transfer.customer;
  const find = (sql: string, ...params: unknown[]): CustomerRow | undefined =>
    db.prepare(`SELECT * FROM customers WHERE ${sql}`).get(...params) as CustomerRow | undefined;

  let existing: CustomerRow | undefined;
  const vat = (value: string | null) => (value ?? '').replace(/\s+/g, '').toUpperCase();
  const vatId = vat(party.vat_id);
  if (partyId !== null) {
    // Several rows can carry one party, and one of them wrongly: a row with
    // another name and another VAT id is another company (party-links.ts).
    existing = (db.prepare('SELECT * FROM customers WHERE party_id = ? ORDER BY id').all(partyId) as CustomerRow[]).find(
      (row) => !isAnotherCompany(row, party),
    );
  }
  if (!existing && vatId !== '') {
    existing = find("vat_id IS NOT NULL AND vat_id <> '' AND UPPER(REPLACE(vat_id, ' ', '')) = ?", vatId);
  }
  // An email or a name is a hint, not an identity: two companies share a
  // bookkeeper's address. A row that is known to be another company — another
  // party, another VAT id — would put this document in the wrong hands.
  const another = (row: CustomerRow) =>
    (partyId !== null && row.party_id !== null && row.party_id !== partyId) || (vatId !== '' && vat(row.vat_id) !== '' && vat(row.vat_id) !== vatId);
  const hint = (sql: string, value: string): CustomerRow | undefined =>
    (db.prepare(`SELECT * FROM customers WHERE ${sql} ORDER BY id`).all(value) as CustomerRow[]).find((row) => !another(row));
  if (!existing && party.email) existing = hint('LOWER(email) = ?', party.email.toLowerCase());
  if (!existing) existing = hint('name = ?', party.name);

  const address = party.address_lines.length > 0 ? party.address_lines.join('\n') : null;

  if (existing) {
    // Enrich, never clobber — the same rule PS-11 applies (see its README).
    // Except the party: PS-11 decides who a company is.
    db.prepare(
      `UPDATE customers SET
         email   = COALESCE(NULLIF(email, ''), ?),
         vat_id  = COALESCE(NULLIF(vat_id, ''), ?),
         address = COALESCE(NULLIF(address, ''), ?),
         party_id = COALESCE(?, party_id)
       WHERE id = ?`,
    ).run(party.email, party.vat_id, address, partyId, existing.id);
    return existing.id;
  }

  const info = db
    .prepare('INSERT INTO customers (name, email, vat_id, address, party_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(party.name, party.email, party.vat_id, address, partyId, nowIso());
  return Number(info.lastInsertRowid);
}

/**
 * Turn a validated document transfer into a DRAFT invoice.
 *
 * Idempotent on the origin reference: a second import of the same offer returns
 * the invoice the first one produced, so a retried request — or an operator
 * clicking twice — can never double-bill. The origin reference is recorded on
 * the invoice, so the paper trail from quote to invoice is in the data, not in
 * someone's memory.
 *
 * An offer confirmed as an order in MOD-17 can reach this module twice, as
 * the offer and as its delivery notes. Whichever comes first bills it; the
 * other way is refused (409) while that invoice stands. Once it is cancelled,
 * or its draft deleted, both ways are open again.
 */
export function importTransfer(
  db: Database.Database,
  value: unknown,
  ctx: ImportContext = {},
): ImportResult {
  const problems = validateTransfer(value);
  if (problems.length > 0) {
    throw new DomainError(
      422,
      'The transferred document is not billable',
      problems.map((p) => ({ field: p.field, message: p.message })),
    );
  }
  const transfer = value as DocumentTransfer;

  // The contract carries any percentage; a line here takes only the rates that
  // exist in Austria and Germany. Said as a refusal, not as a failed CHECK.
  const unknownRates = transfer.lines.flatMap((l, i) =>
    (VAT_RATES as readonly number[]).includes(l.vat_rate) ? [] : [{ field: `lines[${i}].vat_rate`, message: `${l.vat_rate} % is not one of: ${VAT_RATES.join(', ')}` }],
  );
  if (unknownRates.length > 0) throw new DomainError(422, 'The transferred document has a VAT rate this module cannot take', unknownRates);

  // This module bills DOCUMENTS. The transfer shape can also carry a pipeline
  // deal — MOD-10 exports one so MOD-13 can quote it — and a deal is a guess
  // about money that nobody has agreed to. Its value is one salesperson's
  // estimate at a rate the CRM did not choose, and turning that into an
  // invoice is the single most expensive mistake this endpoint could make.
  //
  // The refusal is explicit rather than implied by a validation failure,
  // because the shape validates perfectly well: only the meaning is wrong, and
  // the operator deserves to be told which.
  const kind = ctx.kind ?? 'offer';
  if (transfer.origin.kind === 'deal') {
    throw new DomainError(
      422,
      `Only an accepted offer can be billed — ${transfer.origin.reference} is a deal.` +
        ' Quote it in MOD-13 first, and bill the offer the customer accepts.',
    );
  }
  if (transfer.origin.kind !== kind) {
    throw new DomainError(422, kind === 'offer' ? `Expected an accepted offer — ${transfer.origin.reference} is a ${transfer.origin.kind}` : `Expected a delivery note — ${transfer.origin.reference} is a ${transfer.origin.kind}`);
  }

  if (transfer.currency !== 'EUR') {
    throw new DomainError(422, `Only EUR can be invoiced today, got ${transfer.currency}`);
  }

  // The idempotency key. An offer keeps its bare number (what every invoice
  // imported so far carries); a delivery note is qualified by its module, so
  // the two numbering schemes can never meet in the one column.
  const reference =
    kind === 'offer' ? transfer.origin.reference.trim() : `${transfer.origin.module}:${transfer.origin.reference.trim()}`;
  const actor = ctx.actor ?? 'import';
  const { source, number } = sourceOf(reference);
  const live = (column: 'origin_offer_number' | 'delivers_offer_number', value: string) =>
    db
      .prepare(`SELECT id, customer_id, number, origin_offer_number AS origin FROM invoices WHERE ${column} = ? AND status <> 'cancelled' ORDER BY id`)
      .all(value) as { id: number; customer_id: number; number: string | null; origin: string }[];
  const nameOf = (invoice: { id: number; number: string | null }) => invoice.number ?? `draft #${invoice.id}`;

  const existing = live('origin_offer_number', reference)[0];
  if (existing) {
    // Imported before the source was told, or before it could be: say it now.
    reportBilled(db, source, number, existing.id, actor);
    return { invoiceId: existing.id, customerId: existing.customer_id, replayed: true };
  }

  const offer = kind === 'delivery' ? (transfer.origin.offer?.reference.trim() ?? null) : null;
  if (offer !== null) {
    const whole = live('origin_offer_number', offer)[0];
    if (whole) {
      // An order's lines never change, so a delivery of it is a part of what
      // that invoice bills: nothing is left to bill, and MOD-17 should know.
      reportBilled(db, source, number, whole.id, actor);
      throw new DomainError(409, `${number} delivers offer ${offer}, which ${nameOf(whole)} already bills as a whole — cancel that invoice first to bill by delivery`);
    }
  }
  if (kind === 'offer') {
    const parts = live('delivers_offer_number', reference);
    if (parts.length > 0) {
      const named = parts.map((p) => `${sourceOf(p.origin).number} (${nameOf(p)})`).join(', ');
      throw new DomainError(409, `Offer ${reference} is already being billed by delivery: ${named} — bill its other delivery notes instead`);
    }
  }

  return db.transaction((): ImportResult => {
    const customerId = resolveLocalCustomer(db, transfer, ctx.partyId ?? transfer.customer.party_id ?? null);
    const invoiceId = createDraft(db, {
      customerId,
      paymentTermsDays: ctx.paymentTermsDays ?? 14,
      note: transfer.note,
      // The day of delivery is the day of supply (§ 14 Abs. 4 Nr. 6 UStG) and
      // decides the VAT period; left out, the invoice date would stand for it.
      deliveryDate: kind === 'delivery' && /^\d{4}-\d{2}-\d{2}$/.test(transfer.origin.issued_at ?? '') ? transfer.origin.issued_at : null,
      lines: transfer.lines.map(toInvoiceLine),
      createdAt: ctx.createdAt,
    });
    db.prepare('UPDATE invoices SET origin_offer_number = ?, delivers_offer_number = ? WHERE id = ?').run(reference, offer, invoiceId);
    reportBilled(db, source, number, invoiceId, actor);
    // Re-read through the module's own accessor so a broken write fails loudly
    // here rather than at finalization.
    getCustomer(db, customerId);
    return { invoiceId, customerId, replayed: false };
  })();
}
