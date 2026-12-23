import type Database from 'better-sqlite3';
import { matchBookings, type AppliedBooking, type BankBooking, type MatchResult, type OpenInvoice } from '../shared/matching.js';
import { fmtEur } from '../shared/money.js';
import { DomainError, listInvoices, recordPayment } from './invoices.js';

/**
 * Incoming payments: what the bank received, against what is still owed.
 *
 * ## The standalone posture, stated once
 *
 * **Nothing here is required to record a payment.** `POST
 * /api/invoices/:id/payments` works exactly as it always has, a human types the
 * amount, and a deployment with no `BANKING_URL` never touches this file. What
 * this adds is the typing removed: the same payments, proposed from what the
 * bank actually received.
 *
 * The matching rules themselves are in `shared/matching.ts` and import nothing
 * — they work on bookings from any source. This file is only the part that
 * needs a database: which invoices are open, which bookings were already used,
 * and writing a confirmed payment.
 *
 * ## Nothing is recorded without a human
 *
 * `suggest` proposes; `apply` records what a person confirmed. There is
 * deliberately no route that does both. A payment recorded against the wrong
 * invoice is two wrong balances and a customer chased for money they already
 * paid — and the bank is only certain about the money, never about which
 * invoice it settles.
 */

/** Every invoice with money still open, in the shape the matcher wants. */
export function openInvoices(db: Database.Database): OpenInvoice[] {
  // From the list query, which derives "still open" as `invoiceDetail` does
  // (test/paging.test.ts holds them together): asking for the detail of every
  // invoice ever sent, paid ones included, stopped the module for 17 seconds
  // at 50,000 of them. Drafts, cancelled and paid invoices are not in it.
  return listInvoices(db, { status: 'sent' })
    .filter((row) => row.open_cents > 0)
    .sort((a, b) => (a.issue_date ?? '').localeCompare(b.issue_date ?? '') || a.id - b.id)
    .map((row) => ({
      id: row.id,
      number: row.number!,
      customer_id: row.customer_id,
      customer_name: row.customer_name,
      open_cents: row.open_cents,
      issue_date: row.issue_date,
      due_date: row.due_date,
    }));
}

/**
 * Each payment from a booking with what it still uses of it. A payment
 * corrected away never was, so its money is free to be placed again; one that
 * was RETURNED did arrive, and the booking stays used.
 */
const USED_SQL = `
  SELECT p.external_ref, p.invoice_id,
         p.amount_cents - COALESCE((SELECT SUM(r.amount_cents) FROM payment_reversals r WHERE r.payment_id = p.id AND r.kind = 'correction'), 0) AS cents
  FROM payments p WHERE p.external_ref IS NOT NULL`;

/** What was already recorded, per booking — the replay guard's memory. */
export function appliedBookings(db: Database.Database): Map<string, AppliedBooking> {
  const rows = db
    .prepare(`SELECT external_ref, invoice_id, cents AS amount_cents FROM (${USED_SQL}) WHERE cents > 0`)
    .all() as { external_ref: string; invoice_id: number; amount_cents: number }[];
  const applied = new Map<string, { cents: number; invoice_ids: Set<number> }>();
  for (const row of rows) {
    const entry = applied.get(row.external_ref) ?? { cents: 0, invoice_ids: new Set<number>() };
    entry.cents += row.amount_cents;
    entry.invoice_ids.add(row.invoice_id);
    applied.set(row.external_ref, entry);
  }
  return applied;
}

/** Match a set of bookings against what is open. Records nothing. */
export function suggest(db: Database.Database, bookings: BankBooking[]): MatchResult {
  return matchBookings(bookings, openInvoices(db), appliedBookings(db));
}

export interface Application {
  /** The booking's identity — see `bookingKey`. */
  bookingKey: string;
  /** What the booking brought in all — the ceiling for everything recorded from it. */
  bookingCents: number;
  invoiceId: number;
  amountCents: number;
  date: string;
  note: string | null;
  /** The person who confirmed the match (rule 4). */
  actor?: string;
}

export interface ApplicationOutcome {
  bookingKey: string;
  invoiceId: number;
  /** `recorded`, or why it was not. */
  status: 'recorded' | 'already_applied' | 'refused';
  message?: string;
}

/**
 * Record what a human confirmed.
 *
 * Each application is independent: one refusal does not abandon the rest, and
 * every outcome is reported. An operator confirming twenty proposals wants the
 * nineteen that worked, plus a straight answer about the twentieth — not a
 * transaction rolled back because one invoice was cancelled meanwhile.
 *
 * One booking may settle several invoices, each of them once: the UNIQUE index
 * on (`external_ref`, `invoice_id`) refuses a repeat, and the transaction below
 * refuses to record more than the booking brought. The check and the write share
 * the transaction, so two operators confirming at the same moment cannot spend
 * the same money on two invoices.
 */
export function apply(
  db: Database.Database,
  applications: Application[],
  now?: () => string,
): ApplicationOutcome[] {
  const outcomes: ApplicationOutcome[] = [];
  const usedOf = db.prepare(`SELECT COALESCE(SUM(cents), 0) AS cents FROM (${USED_SQL}) WHERE external_ref = ?`);
  const recorded = db.prepare(`SELECT 1 FROM (${USED_SQL}) WHERE external_ref = ? AND invoice_id = ? AND cents > 0`);
  for (const application of applications) {
    // For the label only, the index is the guarantee: without this a second
    // confirmation would run into the overpayment check and read as "refused".
    if (recorded.get(application.bookingKey, application.invoiceId) !== undefined) {
      outcomes.push({
        bookingKey: application.bookingKey,
        invoiceId: application.invoiceId,
        status: 'already_applied',
      });
      continue;
    }
    try {
      db.transaction(() => {
        const left = application.bookingCents - (usedOf.get(application.bookingKey) as { cents: number }).cents;
        if (application.amountCents > left) {
          const message =
            left <= 0
              ? 'All of this transfer is already recorded on other invoices'
              : `Only ${fmtEur(left)} of this transfer is left to record`;
          throw new DomainError(422, 'Validation failed', [{ field: 'amount_cents', message }]);
        }
        recordPayment(db, application.invoiceId, {
          date: application.date,
          amountCents: application.amountCents,
          note: application.note,
          externalRef: application.bookingKey,
          actor: application.actor ?? null,
          ...(now === undefined ? {} : { createdAt: now() }),
        });
      })();
      outcomes.push({ bookingKey: application.bookingKey, invoiceId: application.invoiceId, status: 'recorded' });
    } catch (err) {
      // The unique index fires as a SqliteError, not a DomainError — this is
      // the same arrival being confirmed twice, which is a no-op and not a
      // failure worth shouting about.
      if (err instanceof Error && /UNIQUE constraint failed: payments\.external_ref/.test(err.message)) {
        outcomes.push({
          bookingKey: application.bookingKey,
          invoiceId: application.invoiceId,
          status: 'already_applied',
        });
        continue;
      }
      if (err instanceof DomainError) {
        // The useful sentence is in `details` — `message` is "Validation
        // failed", which tells an operator nothing about which one failed.
        outcomes.push({
          bookingKey: application.bookingKey,
          invoiceId: application.invoiceId,
          status: 'refused',
          message: err.details[0]?.message ?? err.message,
        });
        continue;
      }
      throw err;
    }
  }
  return outcomes;
}
