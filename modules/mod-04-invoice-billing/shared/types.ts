/**
 * Domain types shared between the Express API and the React client.
 * The single source of truth for statuses and VAT rates lives here so
 * server and client can never disagree.
 */

import type { LineRounding } from './money.js';
import type { UnitCode } from './units.js';

/**
 * STORED lifecycle status. Only three values ever hit the database:
 *   draft      no number yet, fully editable, deletable
 *   sent       number assigned, immutable, payments allowed
 *   cancelled  keeps its number forever, nothing else allowed
 * "paid" is NOT stored — it is derived (a sent invoice whose payments
 * cover the gross total), so it can never drift out of sync.
 */
export const STORED_STATUSES = ['draft', 'sent', 'cancelled'] as const;
export type StoredStatus = (typeof STORED_STATUSES)[number];

/** Derived lifecycle status as reported by the API. */
export const STATUSES = ['draft', 'sent', 'paid', 'cancelled'] as const;
export type InvoiceStatus = (typeof STATUSES)[number];

/** Derived payment status — sum of payments vs. gross total. */
export const PAYMENT_STATUSES = ['unpaid', 'partially_paid', 'paid'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export interface Customer {
  id: number;
  name: string;
  email: string | null;
  vat_id: string | null;
  /** The address block as printed on the PDF, one line per line. */
  address: string | null;
  created_at: string;
  // ── E-invoice master data (all optional; see shared/address.ts) ──
  /** Structured address. Empty fields are read from `address` instead. */
  street?: string | null;
  postcode?: string | null;
  city?: string | null;
  /** ISO 3166-1 alpha-2. Empty → the address's country line, else the VAT id's prefix. */
  country_code?: string | null;
  /**
   * BT-10 Buyer reference — the Leitweg-ID for German public bodies, or
   * whatever reference a business customer wants quoted. The default for this
   * customer's invoices; an invoice may carry its own.
   */
  buyer_reference?: string | null;
  /** BT-49 where the buyer receives e-invoices. Empty → `email`. */
  einvoice_address?: string | null;
  /**
   * Our supplier number at this customer (ebInterface InvoiceRecipientsBillerID).
   * The Republic of Austria assigns one and requires it on every invoice.
   */
  supplier_number?: string | null;
  /**
   * BT-47, the customer's register number ("HRB 12345"). Identifies a buyer
   * without a VAT id for domestic reverse charge (BR-AE-02).
   */
  registration?: string | null;
  /** The customer's personal account (Debitor) in DATEV / BMD. Empty → numbered from settings. */
  debtor_account?: number | null;
  /**
   * The e-invoice this customer has to receive. Set, an invoice is only sent
   * once it renders in that format; `none` is the explicit answer for
   * customers who get none (consumers, abroad), NULL that nobody decided.
   */
  einvoice_format?: EInvoiceFormatChoice | null;
}

/**
 * The e-invoice formats a customer can be set to receive, plus `none`. The
 * three formats are shared/ebinterface.ts's `EInvoiceFormat`.
 */
export const EINVOICE_FORMAT_CHOICES = ['xrechnung', 'zugferd', 'ebinterface', 'none'] as const;
export type EInvoiceFormatChoice = (typeof EINVOICE_FORMAT_CHOICES)[number];

/**
 * The VAT category of an invoice's 0 % lines (EN 16931 BT-118 / UNCL 5305).
 *
 * A 0 % rate on its own says nothing about WHY no VAT is charged, and an
 * e-invoice — like the law behind the PDF — has to say it:
 *
 *   E   steuerfrei (exempt), e.g. § 4 UStG / § 6 UStG-AT, or the
 *       Kleinunternehmer under § 19 UStG — the reason is required
 *   AE  Reverse Charge — the recipient owes the VAT (§ 13b UStG / § 19 UStG-AT)
 *   K   innergemeinschaftliche Lieferung — intra-EU supply of goods
 *   G   Ausfuhrlieferung — export outside the EU
 *   Z   zero-rated (Nullsatz, e.g. photovoltaics in DE)
 *   O   not subject to VAT (nicht steuerbar) — may not be mixed with other categories
 *
 * Lines with a rate above 0 are always `S` (standard). An invoice holds one
 * category for all its 0 % lines; two different exemptions belong on two
 * invoices.
 */
export const TAX_EXEMPTION_CATEGORIES = ['E', 'AE', 'K', 'G', 'Z', 'O'] as const;
export type TaxExemptionCategory = (typeof TAX_EXEMPTION_CATEGORIES)[number];

export interface InvoiceLine {
  id: number;
  invoice_id: number;
  position: number;
  description: string;
  quantity: number;
  /** UN/ECE Rec 20 (shared/units.ts); C62 for every line from before units existed. */
  unit: UnitCode;
  unit_price_cents: number;
  vat_rate: number;
  /** Derived: round(quantity × unit_price_cents). Never stored. */
  net_cents: number;
}

export interface Payment {
  id: number;
  invoice_id: number;
  date: string;
  amount_cents: number;
  note: string | null;
  created_at: string;
  /** Who recorded it; null on payments from before the column existed. */
  actor: string | null;
  /** What was taken back of it, oldest first. The payment itself never changes. */
  reversals: PaymentReversal[];
}

/**
 * Part or all of a payment taken back: `correction` — it was recorded wrongly
 * and never was; `returned` — it was real and the money went back (a returned
 * direct debit, a refund).
 */
export interface PaymentReversal {
  id: number;
  payment_id: number;
  kind: PaymentReversalKind;
  date: string;
  amount_cents: number;
  reason: string;
  actor: string;
  created_at: string;
}
export const PAYMENT_REVERSAL_KINDS = ['correction', 'returned'] as const;
export type PaymentReversalKind = (typeof PAYMENT_REVERSAL_KINDS)[number];

/** One row of the invoice list — everything money/status is derived. */
export interface InvoiceRow {
  id: number;
  number: string | null;
  customer_id: number;
  customer_name: string;
  status: InvoiceStatus;
  payment_status: PaymentStatus;
  issue_date: string | null;
  due_date: string | null;
  /** Derived: sent (not fully paid, not cancelled) and due date < today. */
  overdue: boolean;
  net_cents: number;
  vat_cents: number;
  gross_cents: number;
  /** Gross of the partial credit notes on this invoice (Teilgutschriften). */
  credited_cents: number;
  paid_cents: number;
  /** gross − credited − paid, never below 0; 0 for drafts and cancelled invoices. */
  open_cents: number;
  created_at: string;
}

export interface VatBreakdownRow {
  rate: number;
  base_cents: number;
  vat_cents: number;
}

export interface InvoiceDetail extends InvoiceRow {
  payment_terms_days: number;
  note: string | null;
  /** BT-10: Leitweg-ID or the customer's reference. Null → the customer's default at issue. */
  buyer_reference: string | null;
  /** Leistungsdatum (BT-72). Null → the issue date, and the PDF says so — unless there is a period. */
  delivery_date: string | null;
  /** Leistungszeitraum (BG-14, BT-73/74), both days inclusive; both null without one. */
  period_start: string | null;
  period_end: string | null;
  /** Why the 0 % lines carry no VAT — see TAX_EXEMPTION_CATEGORIES. */
  tax_exemption_category: TaxExemptionCategory | null;
  tax_exemption_reason: string | null;
  /**
   * True when the seller and buyer were frozen into the invoice when it was
   * issued, so the PDF, the XRechnung and the ZUGFeRD file show them as they
   * were on that day. False for drafts — and for invoices issued before this
   * existed, which read today's master data.
   */
  parties_frozen: boolean;
  /**
   * How the line nets are rounded (shared/money.ts): the rule the invoice was
   * finalized under, the current one for a draft. A credit note on it is
   * computed the same way, the client's preview included.
   */
  line_rounding: LineRounding;
  cancelled_at: string | null;
  /** The day it was cancelled, in the business time zone: the cancellation's own date. */
  cancelled_on: string | null;
  cancellation_reason: string | null;
  /** Who cancelled it; null on cancellations from before the column existed. */
  cancelled_by: string | null;
  /** The language its documents are written in, as of its issue ("de"); null on a draft, which follows DEFAULT_LANGUAGE. */
  language: string | null;
  lines: InvoiceLine[];
  vat_breakdown: VatBreakdownRow[];
  payments: Payment[];
  /** What it bills: an offer's number, or `mod-17-orders-delivery:LS-…`; null when written here. */
  origin_reference: string | null;
  /** Cancelled invoices for the same offer or delivery that this one takes the place of. */
  replaces: { id: number; number: string }[];
  credit_notes: CreditNote[];
  /** Per VAT rate, the net a further credit note may still take back. */
  creditable: VatBreakdownRow[];
}

/**
 * A partial credit note (Teilgutschrift / Rechnungskorrektur): its own
 * document with its own number, correcting part of one issued invoice.
 * Immutable once issued; amounts are positive, as on a type-381 document.
 */
export interface CreditNote {
  id: number;
  invoice_id: number;
  invoice_number: string;
  /** "<invoice number>-GS<n>". */
  number: string;
  issue_date: string;
  reason: string;
  lines: InvoiceLine[];
  vat_breakdown: VatBreakdownRow[];
  /**
   * Cents of VAT in `vat_breakdown` beyond the rounding of its own base. Two
   * halves of 1.00 € at 19 % round to 0.10 € each while the invoice charged
   * 0.19 €: the credit note taking the rest states 0.09 €. Mostly empty.
   */
  vat_rounding: { vat_rate: number; cents: number }[];
  net_cents: number;
  vat_cents: number;
  gross_cents: number;
  actor: string;
  created_at: string;
}

/** One row of a customer statement, in chronological order. */
export interface LedgerEntry {
  date: string;
  type: 'invoice' | 'cancellation' | 'credit_note' | 'payment' | 'payment_reversal';
  invoice_id: number;
  /** The invoice's number — the credit note's own for a credit note. */
  number: string;
  /** Signed cents: +gross for invoices, −gross for cancellations and credit notes, −amount for payments, +amount for reversals of one. */
  amount_cents: number;
  /** Running balance after this entry. */
  balance_cents: number;
}

export interface Ledger {
  customer: Customer;
  entries: LedgerEntry[];
  /** Gross total of finalized, non-cancelled invoices. */
  invoiced_cents: number;
  /** Gross of the credit notes on those invoices. */
  credited_cents: number;
  paid_cents: number;
  /** invoiced − credited − paid — always equals the last entry's running balance. */
  balance_cents: number;
}

export interface FieldError {
  field: string;
  message: string;
}

// ── Payables: the bills we owe and the bank file that pays them ────────

/**
 * DERIVED bill status. Like an invoice's "paid", none of this is a column:
 * the database stores only the facts (`paid_at`, `cancelled_at`, and whether
 * an active payment-run item exists), and the label is computed at read time
 * so it cannot drift away from them.
 *
 *   open       payable — editable, cancellable, may go into a payment run
 *   scheduled  in an active payment run: the file has been produced, the
 *              bank has not been confirmed to have executed it yet
 *   paid       settled (the run was marked executed, or someone paid it by
 *              other means and recorded that)
 *   cancelled  we are not paying it — kept, never deleted
 */
export const BILL_STATUSES = ['open', 'scheduled', 'paid', 'cancelled'] as const;
export type BillStatus = (typeof BILL_STATUSES)[number];

/**
 * DERIVED payment-run status, from the timestamps on the row.
 *
 *   created    the file exists and is downloadable; nothing has been sent
 *   submitted  handed to the bank over EBICS (PS-12). Its bills stay
 *              `scheduled`: the bank accepting a FILE is not the bank having
 *              PAID it, and pretending otherwise would mark bills settled that
 *              may still bounce.
 *   executed   the money moved — the bank confirmed it, or an operator did
 *   rejected   the bank refused the whole file. Its bills are released back to
 *              `open`, because a refused file is one nobody acted on.
 *   discarded  we threw it away without sending it. Also releases the bills.
 *
 * `rejected` and `discarded` end in the same place and are still kept apart:
 * one is the bank's decision and one is ours, and an operator chasing a
 * missing payment needs to know which.
 */
export const RUN_STATUSES = ['created', 'submitted', 'executed', 'rejected', 'discarded'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** Someone we pay. The IBAN is stored normalized (no spaces, upper case). */
export interface Creditor {
  id: number;
  name: string;
  iban: string;
  bic: string | null;
  note: string | null;
  created_at: string;
}

/** Why a creditor's bills stay out of payment runs for now (server/bills.ts `bankChangeHold`). */
export interface BankChangeHold {
  /** When the IBAN or BIC last changed, and who changed it. */
  changed_at: string;
  changed_by: string;
  /** "YYYY-MM-DD" — the first day its bills may be paid without a confirmation. */
  held_until: string;
}

export type CreditorHistoryEvent = 'created' | 'changed' | 'confirmed' | 'deleted';

/** One append-only line of a creditor's history: one field, before and after, and who. */
export interface CreditorHistoryEntry {
  id: number;
  creditor_id: number;
  event: CreditorHistoryEvent;
  field: 'name' | 'iban' | 'bic' | 'note';
  old_value: string | null;
  new_value: string | null;
  actor: string;
  at: string;
}

export interface CreditorRow extends Creditor {
  bill_count: number;
  /** Gross still owed to this creditor: bills that are neither paid nor cancelled. */
  open_cents: number;
  /**
   * The Austrian tax office this creditor's IBAN belongs to, when it is one.
   *
   * A hint, not a rule: the list it comes from is marked non-normative and
   * changes. It exists so a screen can say "this is Finanzamt Linz — send it
   * as a Finanzamtszahlung?" rather than leaving an operator to know.
   */
  finanzamt: { office: number; name: string } | null;
  /** Set while a changed bank account waits for a second person. */
  bank_hold: BankChangeHold | null;
}

/** One incoming bill — what we owe, to whom, by when. */
export interface Bill {
  id: number;
  creditor_id: number;
  /** The supplier's own invoice number. Unique per creditor: no double entry. */
  reference: string;
  /** Payment purpose override; the reference is used when this is null. */
  remittance: string | null;
  /** Gross amount to transfer, in integer cents. Bills carry no VAT split. */
  amount_cents: number;
  issue_date: string | null;
  due_date: string;
  note: string | null;
  paid_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  /** The MOD-06 purchase order this bill is for — matched before it is paid. */
  po_number: string | null;
  /** The net amount, needed to match: purchase orders are priced net. */
  net_cents: number | null;
  /** How the bill was read from its document (null = typed): "e-invoice:cii", "text", "model:anthropic" … */
  read_from: string | null;
  /** SHA-256 of the document it was read from — the same file uploaded again is recognised. */
  document_sha256: string | null;
  /** The MOD-11 expense claim this bill pays an employee for (null for a supplier's bill). */
  expense_claim: string | null;
  /** When MOD-11 confirmed it heard the bill was paid; null while it has not. */
  expense_reported_at: string | null;
}

/**
 * One line of the supplier's invoice, as it was invoiced — a copy of the
 * document, kept so the bill can be checked against it and, later, matched
 * line by line. The bill's amounts are its own fields; nothing is summed
 * from these into what is paid.
 */
export interface BillLine {
  position: number;
  description: string;
  /** The supplier's article number (EN 16931 BT-155). */
  item_id: string | null;
  quantity: number | null;
  unit_code: string | null;
  unit_price_cents: number | null;
  /** May be negative: a discount line. */
  net_cents: number;
  vat_rate: number | null;
}

/** One row of the bills list — status, creditor and overdue are all derived. */
/** A supplier's document as it arrived, without its bytes (server/bill-documents.ts). */
export interface BillDocument {
  id: number;
  filename: string;
  content_type: string;
  sha256: string;
  size: number;
  created_at: string;
  created_by: string;
}

export interface BillRow extends Bill {
  creditor_name: string;
  creditor_iban: string;
  creditor_bic: string | null;
  status: BillStatus;
  /** Derived: open (not scheduled, paid or cancelled) and due date < today. */
  overdue: boolean;
  /** The active payment run this bill sits in, when it is scheduled. */
  payment_run_id: number | null;
  /** What the payment file will say — the remittance, or the reference. */
  payment_reference: string;
  /** Derived: where the three-way match stands for this bill. */
  match: BillMatch;
  /** The supplier's lines, in order; empty when the bill was typed without them. */
  lines: BillLine[];
  /** The invoice as the supplier sent it, kept unaltered; empty when nobody added it. */
  documents: BillDocument[];
  /** The mail its original came in with, when it was taken from the mailbox (server/incoming-documents.ts). */
  incoming: { id: number; from_address: string | null; subject: string; received_at: string } | null;
  /** Derived: the lines' net, summed — null without lines. Compared with `net_cents`, never replacing it. */
  lines_net_cents: number | null;
}

// ── The three-way match (server/bill-match.ts; the verdict is MOD-06's) ──

/** MOD-06's answer, as it sends it. */
export interface MatchVerdict {
  po_number: string;
  supplier_name: string;
  po_status: string;
  ordered_cents: number;
  received_cents: number;
  invoiced_cents: number;
  tolerance_cents: number;
  result: 'matched' | 'awaiting_receipt' | 'over_invoiced' | 'not_ordered';
  difference_cents: number;
  message: string;
  /** MOD-06's line-by-line answer, when the bill had lines; absent from an older MOD-06. */
  lines?: MatchLineVerdict[];
  /** How many lines hold the bill on their own. */
  line_issues?: number;
}

/** One invoiced line against its PO line, as MOD-06 answers it. */
export interface MatchLineVerdict {
  item_id: string | null;
  description: string;
  po_position: number | null;
  matched_by: 'sku' | 'description' | null;
  invoiced_quantity: number | null;
  received_quantity: number | null;
  ordered_quantity: number | null;
  invoiced_net_cents: number;
  invoiced_unit_price_cents: number | null;
  ordered_unit_price_cents: number | null;
  result: 'ok' | 'awaiting_receipt' | 'over_ordered' | 'price_above' | 'not_on_po' | 'unchecked';
  issue: boolean;
  message: string;
}

/** One recorded check, append-only. `unknown_po` and `error` are this module's. */
export interface BillMatchCheck {
  id: number;
  result: MatchVerdict['result'] | 'unknown_po' | 'error';
  message: string;
  ordered_cents: number | null;
  received_cents: number | null;
  invoiced_cents: number;
  tolerance_cents: number | null;
  /** Lines that hold the bill even when the amount matched. */
  line_issues: number;
  lines: MatchLineVerdict[];
  /** Whose purchase order it is, as MOD-06 says; null when it did not. */
  supplier_name: string | null;
  /** 1 when that is not the bill's creditor: held, whatever the amounts say. */
  supplier_differs: number;
  actor: string;
  checked_at: string;
}

export interface BillMatchRelease {
  check_id: number;
  reason: string;
  actor: string;
  at: string;
}

/**
 * - `not_linked` — no purchase order named; nothing to match.
 * - `not_checked` — named, but MOD-06 never answered (or is not wired).
 * - `matched` — the latest answer says it may be paid.
 * - `held` — the latest answer says it may not; a payment run refuses it.
 * - `released` — held, and a manager released that verdict with a reason.
 */
export type BillMatchState = 'not_linked' | 'not_checked' | 'matched' | 'held' | 'released';

export interface BillMatch {
  state: BillMatchState;
  /** The latest answer MOD-06 gave (errors aside — an outage keeps it). */
  check: BillMatchCheck | null;
  /** The latest failed attempt after it, if any — shown, never decisive. */
  last_error: BillMatchCheck | null;
  release: BillMatchRelease | null;
}

/**
 * One transfer inside a payment run — a FROZEN snapshot of the bill and its
 * creditor as they were when the file was produced. Renaming a supplier or
 * correcting their IBAN afterwards must not change a file the bank already
 * has, so nothing here is read back through a join.
 */
export interface PaymentRunItem {
  bill_id: number;
  position: number;
  end_to_end_id: string;
  amount_cents: number;
  creditor_name: string;
  creditor_iban: string;
  creditor_bic: string | null;
  remittance: string;
  /** The bill's reference, for the screen — never part of the file itself. */
  reference: string;
  /** The bank's word on this one transfer, when it answered for it by name. */
  bank_status: 'settled' | 'rejected' | 'contested' | null;
  bank_message: string | null;
}

export interface PaymentRunRow {
  id: number;
  /** The pain.001 `MsgId`: the bank's duplicate check, and this run's name. */
  message_id: string;
  /** The version of the file, fixed when the run was made. */
  pain_version: string;
  execution_date: string;
  status: RunStatus;
  debtor_name: string;
  debtor_iban: string;
  debtor_bic: string | null;
  item_count: number;
  total_cents: number;
  created_by: string | null;
  created_at: string;
  executed_at: string | null;
  discarded_at: string | null;
  submitted_at: string | null;
  rejected_at: string | null;
  /** PS-12's id for the bank order, when this run was sent over EBICS. */
  banking_order_id: string | null;
  /**
   * PS-12's own word for that order: `accepted`, `rejected`, or `failed`.
   *
   * `failed` is the one to read carefully — it means the conversation with the
   * bank broke and whether the file arrived is UNKNOWN. The run shows as
   * `submitted` and its bills stay scheduled, which is the safe direction: the
   * money may have moved. It needs a human and a phone call, not a retry.
   *
   * `unknown` is this module's own word for the same thing one step earlier:
   * the file was handed to PS-12 and no answer came back.
   *
   * `partial`: the bank refused some of the transfers. The items say which;
   * only their bills went back to `open`.
   */
  bank_status: string | null;
  bank_message: string | null;
  /**
   * `TAXS` for a Finanzamtszahlung, null for an ordinary SEPA credit transfer
   * — which is every run made before this existed, and most runs after it.
   */
  category_purpose: 'TAXS' | null;
  /**
   * Whether the remittance lines were checked against a published format.
   *
   * Null on an ordinary run: there is no Austrian format to check. True on
   * every TAXS or CPPP run made since the PSA formats were shipped, which is
   * all of them going forward.
   *
   * **False means the run predates those formats** — it was created by a build
   * that had no pattern for these and let the reference through unverified.
   * Recorded at creation rather than derived, which is the only reason those
   * runs can still be told apart from checked ones.
   */
  remittance_format_checked: boolean | null;
}

export interface PaymentRunDetail extends PaymentRunRow {
  items: PaymentRunItem[];
  /** Set on the API response, not stored: whether PS-12 Banking is wired. */
  banking_configured?: boolean;
}

/** What the payment screens need to know before offering to build a file. */
export interface PaymentConfig {
  /** The debtor: this installation's own account, from SELLER_* / PS-11. */
  debtor_name: string;
  debtor_iban: string;
  debtor_bic: string | null;
  /** False when the configured IBAN is missing or invalid — see `problem`. */
  ready: boolean;
  problem: string | null;
  pain_version: string;
  batch_booking: boolean;
  /**
   * True when PS-12 Banking is wired (`BANKING_URL` set), so a run can be sent
   * rather than downloaded. False is the standalone posture and not an error —
   * the download is the primary path and the only one most installations need.
   */
  banking_configured: boolean;
}

// ── Incoming payments matched against open invoices ───────────────────

/**
 * A proposal: this money looks like it settles that invoice.
 *
 * Nothing is recorded until a person confirms one. The bank is certain about
 * the money and never about which invoice it belongs to.
 */
export interface ReceivableProposal {
  booking: {
    key: string;
    /** Exactly what the bank wrote, unsigned. Always present. */
    amount_text: string;
    /** The same in cents, or null where the bank sent something finer. */
    amount_cents: number | null;
    currency: string;
    credit: boolean;
    reversal: boolean;
    booking_date: string | null;
    counterparty_name: string | null;
    counterparty_iban: string | null;
    remittance: string | null;
    creditor_reference: string | null;
    end_to_end_id: string | null;
    /** How many payments a collective booking covers; null for an ordinary one. */
    batch_count: number | null;
  };
  invoice: {
    id: number;
    number: string;
    customer_id: number;
    customer_name: string;
    open_cents: number;
    issue_date: string | null;
    due_date: string | null;
  };
  /**
   * How it was arrived at, strongest first. Worth showing: "the payer quoted
   * the invoice number" and "this is the only open invoice for that amount"
   * deserve very different amounts of attention.
   */
  reason: 'creditor_reference' | 'end_to_end_id' | 'remittance_number' | 'customer_and_amount' | 'amount_only';
  amount_cents: number;
  /** True when this proposal closes the invoice. */
  settles_invoice: boolean;
  /** True when the whole booking goes into this one proposal. */
  uses_whole_booking: boolean;
}

/** A booking nothing was proposed for, and why. */
export interface UnmatchedReceivable {
  booking: ReceivableProposal['booking'];
  /** What is left of a booking that was partly recorded; null when none of it was. */
  left_cents: number | null;
  why:
    | 'debit'
    | 'reversal'
    | 'already_applied'
    | 'no_candidate'
    | 'ambiguous'
    | 'amount_unreadable'
    | 'foreign_currency'
    | 'collective';
}

export interface ReceivableSuggestions {
  proposals: ReceivableProposal[];
  unmatched: UnmatchedReceivable[];
  /** Credits still needing a human — the number that says whether this works. */
  unmatched_count: number;
}

export interface ReceivableOutcome {
  bookingKey: string;
  invoiceId: number;
  status: 'recorded' | 'already_applied' | 'refused';
  message?: string;
}

// ── Dunning (server/dunning.ts) ─────────────────────────────────────────

export interface DunningLevel {
  /** What the letter is called, e.g. "Zahlungserinnerung", "1. Mahnung". */
  name: string;
  /** From how many days after the due date this level may go out. */
  days_after_due: number;
  /** Mahnspesen stated on the letter, in cents. Not booked onto the invoice. */
  fee_cents: number;
  /** The body of the letter, after the salutation. */
  text: string;
}

export interface DunningSettings {
  levels: DunningLevel[];
  /** At least this many days between two notices for the same invoice. */
  min_days_between: number;
  /** Default interest per year, stated on the letter; null = none. */
  interest_rate_percent: number | null;
}

/** A notice that went out — append-only; the letter is rendered from it. */
export interface DunningNotice {
  id: number;
  invoice_id: number;
  level: number;
  level_name: string;
  issued_on: string;
  days_overdue: number;
  open_cents: number;
  fee_cents: number;
  interest_rate_percent: number | null;
  interest_cents: number;
  text: string;
  actor: string;
  created_at: string;
}

/** Where an overdue invoice stands — derived on every read, never stored. */
/** A due invoice a dunning run did not remind, and why. */
export interface DunningRunSkip {
  invoice_id: number;
  number: string;
  reason: string;
}

export interface DunningRow {
  invoice_id: number;
  number: string;
  customer_id: number;
  customer_name: string;
  due_date: string;
  days_overdue: number;
  open_cents: number;
  notices: DunningNotice[];
  /** The level that comes next, or null after the last one. */
  next_level: number | null;
  next_level_name: string | null;
  /** From when the next notice may go out. */
  next_on: string | null;
  due_now: boolean;
}

// ── Recurring invoices (server/recurring.ts) ────────────────────────────

export const RECURRING_INTERVALS = ['monthly', 'quarterly', 'yearly'] as const;
export type RecurringInterval = (typeof RECURRING_INTERVALS)[number];

/** A template that turns each period into a draft. Its schedule is derived, never stored. */
export interface RecurringTemplate {
  id: number;
  name: string;
  customer_id: number;
  customer_name: string;
  interval: RecurringInterval;
  start_date: string;
  /** Last day a period may START on; null = open-ended. */
  end_date: string | null;
  active: boolean;
  payment_terms_days: number;
  note: string | null;
  lines: { description: string; quantity: number; unit: UnitCode; unit_price_cents: number; vat_rate: number }[];
  buyer_reference: string | null;
  tax_exemption_category: TaxExemptionCategory | null;
  tax_exemption_reason: string | null;
  /** Periods that have begun and have no draft yet. */
  due_periods: number;
  /** The first period not yet invoiced; null when paused or ended. */
  next_period_start: string | null;
  /** The latest generated periods, newest first. */
  recent: { period_start: string; period_end: string; invoice_id: number | null; number: string | null; status: string | null }[];
  created_by: string;
}

// ── Reading a bill from its document (server/bill-reading.ts; PS-15 reads) ──

export interface BillReadingSettings {
  /**
   * The model PS-15 may ask PS-04 for, for documents without structured
   * data; null = patterns only, offline. `tier:<class>` asks PS-04's class of approved
   * models — those on the company's own server (PS-14) first — for text only.
   */
  model: 'anthropic' | 'openai' | 'gemini' | 'ollama' | 'kimi' | 'tier:small' | 'tier:medium' | 'tier:large' | null;
}

/** What the bill form is pre-filled with. A person checks it and saves. */
export interface BillProposal {
  creditor: { id: number; name: string; matched_by: 'iban' | 'name' } | null;
  /** No creditor matched: the one to create, from the document. */
  new_creditor: { name: string; iban: string; bic: string | null } | null;
  reference: string | null;
  amount_cents: number | null;
  net_cents: number | null;
  issue_date: string | null;
  due_date: string | null;
  po_number: string | null;
  remittance: string | null;
  /** The invoice's lines, as read — taken over into the bill when it is saved. */
  lines: BillLine[];
  /** A bill already entered from this document, or with this supplier's number. */
  duplicate_of: number | null;
  read_from: string;
  document_sha256: string;
  warnings: string[];
  /**
   * The fields a person must compare with the document: `model` — read by an
   * AI model; `guess` — taken without a label; `doubtful` — the document's own
   * label says something else. A field not named was read exactly or is empty.
   */
  check: Partial<Record<'supplier' | 'iban' | 'reference' | 'amount' | 'net' | 'issue_date' | 'due_date' | 'po_number' | 'remittance', 'model' | 'guess' | 'doubtful'>>;
}

// ── Supplier invoices from a mailbox (server/bill-mailbox.ts, server/incoming-documents.ts) ──

/** Derived from what was decided about the document and where its bytes are already. */
export const INCOMING_STATES = ['waiting', 'duplicate', 'billed', 'set_aside'] as const;
export type IncomingState = (typeof INCOMING_STATES)[number];

/** A mail as far as it is kept: who, what about, when — never its text. */
export interface IncomingMail {
  id: number;
  /** As the mail states it. Nobody checked it, and nothing is decided by it. */
  from_name: string | null;
  from_address: string | null;
  subject: string;
  /** The mail's own date, when it had one that can be read. */
  sent_at: string | null;
  received_at: string;
  /** What of it was not taken over, and why. */
  left_out: string | null;
}

export interface IncomingBillDocument extends IncomingMail {
  mail_id: number;
  filename: string;
  content_type: string;
  sha256: string;
  size: number;
  files_in_mail: number;
  state: IncomingState;
  /** The last decision: the bill it became, or why it was set aside. */
  reason: string | null;
  decided_by: string | null;
  decided_at: string | null;
  bill_id: number | null;
  bill_reference: string | null;
  /** The bill that has the same file. */
  on_bill: number | null;
  /** The same file, received before this one. */
  earlier: { id: number; received_at: string; state: IncomingState; reason: string | null; decided_by: string | null; bill_id: number | null; bill_reference: string | null } | null;
  /** When it is deleted unless it becomes a bill; null once it has. */
  deleted_on: string | null;
}

export interface BillMailboxSettings {
  enabled: boolean;
  /** The PS-05 connection (provider `imap`) to read. */
  connection_id: number | null;
  poll_seconds: number;
  /** How long a document that became no bill is kept. */
  retention_days: number;
}

export interface BillMailboxStatus extends BillMailboxSettings {
  /** False without INTEGRATION_URL and the service token. */
  configured: boolean;
  updated_at: string | null;
  updated_by: string | null;
  connections: { id: number; name: string; account: string | null; status: string }[];
  connections_error: string | null;
  /** Since the server started. */
  last_poll: { at: string; ok: boolean; messages: number; error: string | null } | null;
}

export interface BillMailboxPoll {
  messages: number;
  documents: number;
  /** Messages nothing could be taken from. */
  without_document: number;
  /** Messages taken before: the mailbox had not heard of it. */
  taken_before: number;
  remaining: number;
}

/** A payment of an invoice started through PS-08 (server/online-payments.ts). */
export interface OnlinePaymentRow {
  id: number;
  invoice_id: number;
  intent_id: number;
  public_id: string;
  amount_cents: number;
  started_by: string;
  started_at: string;
  /** PS-08's word, as last heard. */
  status: string;
  checked_at: string;
  /** Why captured money could not be booked — for a person to resolve. */
  problem: string | null;
  booked: boolean;
}
