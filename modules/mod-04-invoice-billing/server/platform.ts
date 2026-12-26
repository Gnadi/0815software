import { msg } from '../shared/i18n.js';
import type { MasterParty } from './party-links.js';
import type { MatchVerdict } from '../shared/types.js';

/** One line invoiced against a PO so far, as sent to MOD-06 to match line by line. */
export interface InvoicedLine {
  item_id: string | null;
  description: string;
  quantity: number | null;
  net_cents: number;
}
import {
  DocumentReadingClient,
  IntegrationClient,
  type MailFetchResult,
  type MailboxProbeResult,
  ServiceError,
  type ReadInvoiceInput,
  type InvoiceExtraction,
  AuditClient,
  BankingClient,
  CustomersClient,
  FilesClient,
  NotificationClient,
  NumberClient,
  PaymentsClient,
  type BankOrder,
  type PaymentIntent,
} from '@0815software/platform-clients';
import type { SelfParty } from './seller.js';
import { DomainError } from './invoices.js';
import { t } from './language.js';
import { bookingKey, type BankBooking } from '../shared/matching.js';

/** What PS-10 is told about the invoice it numbers. */
export interface NumberDraw {
  /** The invoice date: its year decides which numbers it belongs to. */
  date: string;
  /** Names the draft, so asking again after a lost answer returns the same number. */
  key: string;
  /** The highest number already given in that year (`highestNumberOf`). */
  usedThrough: number;
}

/** Which period of bookings to ask the bank for. */
export interface BookingRange {
  /** Inclusive ISO dates, on the booking date. */
  from?: string;
  to?: string;
  limit?: number;
}

/**
 * Optional integration with the Platform Services. Every hook is best-effort
 * and never throws: when a service URL is not configured the corresponding
 * client is simply absent and the module keeps its standalone behaviour, so
 * mod-04 still runs perfectly on its own.
 *
 * Wired here:
 *   - PS-03 Notification Hub — email the customer that an invoice was issued
 *   - PS-06 File Storage      — archive the rendered invoice PDF
 *   - PS-07 Audit Log         — record the issue event on the tamper-evident trail
 *   - PS-08 Payments          — collect payment for an invoice's open balance
 *   - PS-12 Banking           — send a payment run to the bank over EBICS
 *                               instead of a human downloading the file, AND
 *                               read back what arrived on the account so
 *                               incoming payments can be matched to invoices
 *   - PS-05 Integration Hub   — read the mailbox suppliers send invoices to
 *   - PS-11 Customers         — resolve an imported customer against the
 *                               stack's party master data, so billing an offer
 *                               bills the same party the quote was for
 *   - MOD-13 Offers           — fetch an accepted offer as a neutral document
 *                               transfer (shared/transfer.ts). The one call
 *                               here that is not a Platform Service; it is
 *                               isolated behind `fetchOffer` so re-pointing it
 *                               at another source touches only this file.
 */

/**
 * Raised when a configured offer source refuses or fails. Carries the upstream
 * status so the route can pass a useful code to the operator rather than 500.
 */
/** How long the offer source gets to answer before the import gives up. */
const OFFER_FETCH_TIMEOUT_MS = 10_000;

export class OfferFetchError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'OfferFetchError';
    this.status = status;
  }
}

export interface PlatformConfig {
  notificationUrl?: string;
  filesUrl?: string;
  auditUrl?: string;
  paymentsUrl?: string;
  numberUrl?: string;
  customersUrl?: string;
  /** Base URL of PS-12 Banking. Unset = the download stays the only path. */
  bankingUrl?: string;
  /** The PS-12 connection key to submit against (default "main"). */
  bankConnection?: string;
  /** Base URL of MOD-13 Offers, for billing an accepted offer. */
  offersUrl?: string;
  /** Base URL of MOD-17 Orders & Delivery Notes, for billing a delivery. */
  ordersUrl?: string;
  procurementUrl?: string;
  /** Base URL of PS-15 Document Reading, which reads supplier invoices into bills. */
  readingUrl?: string;
  /** Base URL of PS-05 Integration Hub, which reads the mailbox suppliers write to. */
  integrationUrl?: string;
  /** READING_TIMEOUT_SECONDS: how long one reading may take (default 90). */
  readingTimeoutSeconds?: number;
  /** Base URL of MOD-11 Time Tracking, whose approved expense claims are paid here. */
  timeTrackingUrl?: string;
  serviceToken?: string;
  /** PEER_TOKEN, for the calls to other modules below — never sent to a service. */
  peerToken?: string;
  /** PS-03 channel name to send invoice emails through. */
  invoiceChannel?: string;
  /** PS-10 scope for invoice numbers (default "invoice"). */
  numberScope?: string;
}

/** The PS-05 calls the mailbox poller makes (server/bill-mailbox.ts). */
export interface MailboxApi {
  connections(): Promise<{ id: number; name: string; account: string | null; status: string }[]>;
  probe(connectionId: number): Promise<MailboxProbeResult>;
  fetch(connectionId: number, limit: number): Promise<MailFetchResult>;
  ack(connectionId: number, uidvalidity: number, uids: number[]): Promise<number>;
}

/**
 * How long PS-05 gets to read the mailbox: it allows the mail server
 * MAIL_TIMEOUT_SECONDS (30) for every step and carries up to 25 MB. Given up
 * earlier, a slow batch would come back unread every time.
 */
export const MAIL_READ_TIMEOUT_MS = 10 * 60_000;

/** The PS-06 bucket of the issued documents; the registry grants this module exactly it. */
const ARCHIVE_BUCKET = 'invoices';

/** A file as the archive (PS-06) takes it. */
export interface ArchivedDocument {
  filename: string;
  contentType: string;
  content: Buffer;
  /** Last day (YYYY-MM-DD) the archive may neither replace nor delete it. */
  retainUntil: string;
}

/** What the archive says it holds now. */
export interface ArchiveReceipt {
  sha256?: string | undefined;
  /** Null: a PS-06 that does not know retention yet took the file and ignored the day. */
  retainUntil: string | null;
}

export interface InvoiceIssuedInfo {
  number: string;
  customerEmail: string | null;
  customerName: string;
  totalFormatted: string;
  actor: string;
}

export interface DunningNoticeInfo {
  invoiceNumber: string;
  levelName: string;
  customerEmail: string | null;
  customerName: string;
  claimedFormatted: string;
  text: string;
  actor: string;
}

export interface CreditNoteInfo {
  number: string;
  invoiceNumber: string;
  totalFormatted: string;
  reason: string;
  actor: string;
}

export interface InvoiceCancelledInfo {
  number: string;
  reason: string;
  actor: string;
}

export interface PaymentRecordedInfo {
  invoiceNumber: string;
  date: string;
  totalFormatted: string;
  actor: string;
}

export interface PayInvoiceInfo {
  number: string;
  amountMinor: number;
  currency: string;
  /**
   * Stable for one attempt at one open amount (server/online-payments.ts): a
   * double-click converges on one intent, while a different amount after a
   * partial payment is a new intent rather than PS-08's 409 forever.
   */
  idempotencyKey: string;
}

/** A PS-08 intent as this module needs it, or null when Payments is not configured. */
export type PaymentResult = { id: number; public_id: string; status: string; amount_minor: number; amount_refunded_minor?: number; checkout_url?: string | null } | null;

/** A customer as PS-11 needs to see it. */
export interface PartyInfo {
  name: string;
  email: string | null;
  vatId: string | null;
  addressLines: string[];
  /** The exporting module and its id for this customer, for traceability. */
  source: string;
  externalId: string;
}

/** Recorded when an offer is billed, so the hand-off is on the audit chain. */
export interface OfferBilledInfo {
  offerNumber: string;
  invoiceId: number;
  customerName: string;
  totalFormatted: string;
  actor: string;
}

/**
 * Recorded when a SEPA payment run changes hands: produced, sent to the bank,
 * refused by it, executed, or thrown away. Money leaving the company is
 * exactly the kind of event an audit log exists for, and when there is no bank
 * connection the file lives only in the operator's download — so the trail has
 * to be here.
 */
export interface PaymentRunEventInfo {
  event: 'created' | 'submitted' | 'outcome_unknown' | 'partly_rejected' | 'rejected' | 'executed' | 'discarded' | 'released';
  runId: number;
  /** The pain.001 MsgId — how the bank identifies the same file. */
  messageId: string;
  count: number;
  totalFormatted: string;
  executionDate: string;
  actor: string;
}

/** A payment run, as PS-12 needs to see it: a file, a name and a total. */
export interface PaymentRunSubmission {
  /** The pain.001 `MsgId` — the run's name, and the bank's duplicate check. */
  messageId: string;
  /** The file itself, byte-identical to what the download hands over. */
  xml: string;
  /** Who pressed "send": PS-12 sees only this module's service token otherwise. */
  actor: string;
}

/** What PS-12 said, or null when it is not configured. */
export type BankOrderResult = {
  orderId: string;
  status: string;
  message: string | null;
  transfers?: { end_to_end_id: string; status: 'settled' | 'rejected' | 'contested'; reason: string | null }[];
  otherTransfers?: 'settled' | 'open';
} | null;

/**
 * The payment file certainly did not reach the bank service. Any OTHER error
 * from `submitPaymentRun` means nobody knows — a timeout says how long we
 * waited, not what happened — and the run must stay as it is.
 */
export class PaymentNotSentError extends Error {}

/** Failures that happen before a single byte of the request is accepted. */
const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

function neverConnected(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
  return [code(err), code((err as Error | null)?.cause)].some((c) => typeof c === 'string' && NEVER_CONNECTED.has(c));
}

/**
 * PS-12 talks to the bank inside the request: one round to open the upload and
 * one per segment, each allowed 30 seconds. The client's ordinary ten seconds
 * gave up while the bank was still answering.
 */
const SUBMIT_TIMEOUT_MS = 180_000;

const bankOrder = (order: BankOrder): NonNullable<BankOrderResult> => ({
  orderId: order.public_id,
  status: order.status,
  message: order.message,
  ...(order.transfers === undefined ? {} : { transfers: order.transfers }),
  ...(order.other_transfers === undefined ? {} : { otherTransfers: order.other_transfers }),
});

/** What `creditorChanged` records: the change, never the account number. */
export interface CreditorChangedInfo {
  actor: string;
  creditorId: number;
  action: 'created' | 'changed' | 'deleted' | 'bank_account_changed' | 'bank_account_confirmed';
  fields: string[];
}

export interface SourceReportInfo {
  number: string;
  action: 'billed' | 'released';
  invoiceId: number;
  /** The person who billed it, or cancelled the invoice — recorded over there. */
  actor: string;
}

export interface PlatformHooks {
  /** Every customer PS-11 holds, to check this module's links against; null without PS-11 or while it is down. */
  masterCustomers?(): Promise<MasterParty[] | null>;
  invoiceIssued(info: InvoiceIssuedInfo): Promise<void>;
  /**
   * Put a file into the archive (PS-06) and say what it holds. Absent
   * without FILES_URL. Throws when it was not taken: the caller writes that
   * down and tries again (server/document-archive.ts).
   */
  archiveDocument?(document: ArchivedDocument): Promise<ArchiveReceipt>;
  /**
   * Create a PS-08 intent for an invoice WITHOUT charging it, so the route can
   * re-check the open amount before anything moves. Null when PAYMENTS_URL is
   * unset. Not best-effort: collecting money IS the operation.
   */
  createPaymentIntent(info: PayInvoiceInfo): Promise<PaymentResult>;
  /** Charge an intent created above. Null when Payments is not configured. */
  confirmPaymentIntent(intentId: number): Promise<PaymentResult>;
  /** Call off an intent nobody has paid yet. Throws when the customer was quicker. */
  cancelPaymentIntent(intentId: number): Promise<PaymentResult>;
  /** Re-read an intent's status — how a payment that settles later is followed up. */
  paymentIntentStatus(intentId: number): Promise<PaymentResult>;
  /**
   * The next invoice number from PS-10, or null to use the local counter.
   * Not best-effort: throws a DomainError saying what to do when PS-10 has none.
   */
  nextInvoiceNumber(draw?: NumberDraw): Promise<string | null>;
  /**
   * Resolve a customer against PS-11's party master data. Returns null when
   * PS-11 is not configured or unreachable; the caller then falls back to its
   * own local matching, so an import works with no platform at all.
   */
  resolveParty(info: PartyInfo): Promise<number | null>;
  /**
   * Register THIS module's own customer id against a PS-11 party, so the master
   * record knows both modules refer to it. Best-effort and idempotent on the
   * PS-11 side; a failure leaves the local row untouched.
   */
  linkParty(partyId: number, localCustomerId: number): Promise<void>;
  /**
   * Fetch an accepted offer from MOD-13 as a document transfer. Returns null
   * when OFFERS_URL is unset — the standalone posture, in which this module has
   * no notion of offers. NOT best-effort: a configured source that fails must
   * surface, because silently inventing an empty invoice would be worse.
   */
  fetchOffer(offerNumber: string): Promise<unknown | null>;
  /** Record the quote-to-invoice hand-off on PS-07, when configured. */
  offerBilled(info: OfferBilledInfo): Promise<void>;
  /**
   * Fetch a delivery note from MOD-17 as a document transfer (kind
   * `delivery`). Null when ORDERS_URL is unset; like `fetchOffer`, a
   * configured source that fails surfaces rather than being papered over.
   */
  fetchDeliveryNote?(number: string): Promise<unknown | null>;
  /**
   * Tell MOD-17 that a delivery note became an invoice here, or that this
   * invoice is gone again. Throws when MOD-17 did not take it: the message is
   * kept and sent again (server/source-reports.ts). Absent when not wired.
   */
  tellOrders?(info: SourceReportInfo): Promise<void>;
  /** The same for an offer of MOD-13. */
  tellOffers?(info: SourceReportInfo): Promise<void>;
  /** Whether MOD-06 is wired — decided by configuration, not by asking it. */
  procurementConfigured?: boolean;
  /**
   * Ask MOD-06 whether `invoicedNetCents` (everything invoiced against the PO
   * so far, net) may be paid. THROWS an `OfferFetchError` with MOD-06's status
   * (404 for an unknown PO) when it refuses or cannot be reached; the caller
   * records that and keeps the last verdict it had.
   */
  matchInvoice?(poNumber: string, invoicedNetCents: number, lines?: InvoicedLine[]): Promise<MatchVerdict>;
  /** Whether PS-08 is wired — decides if the invoice offers a payment link. */
  paymentsConfigured?: boolean;
  /** Whether MOD-11 is wired — decided by configuration, not by asking it. */
  expenseClaimsConfigured?: boolean;
  /** MOD-11's approved claims waiting to be paid by transfer. THROWS an OfferFetchError when it fails. */
  listExpenseClaims?(): Promise<unknown>;
  /** One approved claim as an expense transfer (shared/expense-transfer.ts). THROWS like the others. */
  fetchExpenseClaim?(number: string): Promise<unknown>;
  /**
   * Tell MOD-11 this module now pays the claim, BEFORE the bill exists: from
   * then on MOD-11 refuses to mark it paid by hand, so it cannot be paid
   * twice. THROWS when MOD-11 does not confirm — the import then stops.
   */
  expenseClaimHandedOver?(info: { number: string; reference: string; actor: string }): Promise<void>;
  /** Tell MOD-11 the claim's bill is paid. THROWS; the caller keeps it to retry. */
  expenseClaimPaid?(info: { number: string; bill: string; reference: string; actor: string }): Promise<void>;
  /** Tell it that the bank sent a reported payment back. */
  expenseClaimReturned?(info: { number: string; bill: string; reference: string; reason: string | null; actor: string }): Promise<void>;
  /** Whether PS-15 is wired — decided by configuration, not by asking it. */
  readingConfigured?: boolean;
  /**
   * Have PS-15 read a supplier invoice. THROWS an `OfferFetchError` with
   * PS-15's status and message (422 for a scan without a vision model, 415
   * for a file it cannot read) or 502 when it cannot be reached — the person
   * then types the bill as before.
   */
  readInvoice?(input: ReadInvoiceInput): Promise<InvoiceExtraction>;
  /** The mailbox suppliers write to, through PS-05 — absent without INTEGRATION_URL and the service token. */
  mailbox?: MailboxApi;
  /**
   * The stack owner's own party from PS-11 — the seller letterhead. Null when
   * PS-11 is unset or has no `self` party yet: the module then uses Settings /
   * the SELLER_* environment. THROWS when PS-11 is configured but unreachable,
   * so the caller can keep the last known party instead — an outage that read
   * as "no party" would print the env placeholders on every invoice issued
   * meanwhile, and freeze them there. See server/seller.ts.
   */
  fetchSelf(): Promise<SelfParty | null>;
  /** Record a payment-run event on PS-07, when configured. Best-effort. */
  paymentRunEvent(info: PaymentRunEventInfo): Promise<void>;
  /**
   * Record that the admin changed the seller or the export settings — which
   * fields, never their values. Optional, so a hand-built set of hooks need
   * not implement it. Best-effort.
   */
  settingsChanged?(info: { actor: string; section: 'seller' | 'accounting' | 'dunning'; fields: string[] }): Promise<void>;
  /**
   * A dunning notice went out: email it to the customer through PS-03 and
   * record it on PS-07, each only when configured. Optional and best-effort —
   * the notice is issued and its letter downloadable either way.
   */
  dunningNoticeIssued?(info: DunningNoticeInfo): Promise<void>;
  /** A partial credit note was issued — recorded on the audit trail (PS-07). */
  creditNoteIssued?(info: CreditNoteInfo): Promise<void>;
  /** An issued invoice was cancelled — recorded on the audit trail (PS-07). */
  invoiceCancelled?(info: InvoiceCancelledInfo): Promise<void>;
  /** A change to the MCP settings or keys (server/mcp.ts) — recorded on the audit trail (PS-07). */
  mcpEvent?(info: { actor: string; action: string; resource: string; metadata?: Record<string, unknown> }): Promise<void>;
  /** A payment was entered by hand — recorded on the audit trail (PS-07). */
  paymentRecorded?(info: PaymentRecordedInfo): Promise<void>;
  /** A payment was taken back — corrected or returned (PS-07). */
  paymentReversed?(info: PaymentRecordedInfo & { kind: string; reason: string }): Promise<void>;
  /** A manager paid a held bill anyway — recorded on the audit trail (PS-07). */
  matchReleased?(info: { actor: string; billId: number; poNumber: string; reason: string }): Promise<void>;
  /**
   * A creditor was created, edited, deleted, or its bank account changed or
   * confirmed — recorded on the audit trail (PS-07): which fields and who,
   * never the account itself. The values are in the module's own
   * `creditor_history`. Best-effort.
   */
  creditorChanged?(info: CreditorChangedInfo): Promise<void>;
  /**
   * What arrived on the bank account, for matching against open invoices.
   *
   * **Null when BANKING_URL is unset** — the standalone posture, in which
   * payments are entered by hand exactly as they always were. Nothing about
   * receivables depends on having a bank connection; this only removes the
   * typing.
   *
   * NOT best-effort: a configured bank that fails must surface, because an
   * empty list silently returned would read as "nobody paid you" — which is a
   * worse lie than an error.
   */
  fetchBankBookings(range: BookingRange): Promise<BankBooking[] | null>;
  /**
   * Hand a payment run to the bank over EBICS. Null when BANKING_URL is unset —
   * the standalone posture, in which the download is the only path.
   *
   * **NOT best-effort, deliberately.** Every other hook here swallows a
   * failure because the local operation is what matters and the platform call
   * is decoration. This one IS the operation: an error swallowed into a
   * shrugged-off warning would leave an operator believing a payment was sent.
   * A failure propagates and the route says what happened.
   *
   * Idempotent on the run's `MsgId`, end to end: a double-clicked button, a
   * retried request and a resubmitted run all converge on one bank order.
   */
  submitPaymentRun(run: PaymentRunSubmission): Promise<BankOrderResult>;
  /** Re-read a bank order's status. Null when PS-12 is not configured. */
  bankOrderStatus(orderId: string): Promise<BankOrderResult>;
  /**
   * The order PS-12 holds for a run whose answer was lost. `undefined` when it
   * never got the file, null when PS-12 is not configured.
   */
  findBankOrder(messageId: string): Promise<BankOrderResult | undefined>;
}

/** The no-op hooks used when nothing is configured. */
export const noopPlatform: PlatformHooks = {
  async invoiceIssued() {
    /* standalone: nothing to do */
  },
  async createPaymentIntent() {
    return null;
  },
  async confirmPaymentIntent() {
    return null;
  },
  async cancelPaymentIntent() {
    return null;
  },
  async paymentIntentStatus() {
    return null;
  },
  async nextInvoiceNumber() {
    return null;
  },
  async resolveParty() {
    return null;
  },
  async linkParty() {
    /* standalone */
  },
  async fetchOffer() {
    return null;
  },
  async offerBilled() {
    /* standalone: nothing to do */
  },
  async fetchSelf() {
    return null;
  },
  async fetchBankBookings() {
    // Standalone: payments are entered by hand, exactly as they always were.
    return null;
  },
  async paymentRunEvent() {
    /* standalone: nothing to do */
  },
  async submitPaymentRun() {
    return null;
  },
  async bankOrderStatus() {
    return null;
  },
  async findBankOrder() {
    return null;
  },
};

/**
 * A number of `..` passes through encodeURIComponent unchanged and `fetch`
 * then resolves it: the call would reach another route of the peer, with our
 * token. No document has such a number.
 */
function refuseDotSegments(url: string, source: string): void {
  if (/\/\.{1,2}(\/|$)/.test(url)) throw new OfferFetchError(404, `The ${source} has no document with this number`);
}

/**
 * GET a document transfer from a peer module (MOD-13 offers, MOD-17
 * delivery notes). Every failure becomes an `OfferFetchError` carrying a
 * status the route can pass on.
 */
async function fetchTransfer(url: string, what: string, source: string, serviceToken?: string): Promise<unknown> {
  refuseDotSegments(url, source);
  // Bounded like every platform-client call: a peer that accepts the
  // connection and then stalls must not hold the operator's import request
  // open indefinitely.
  let res: Response;
  try {
    res = await fetch(url, {
      headers: serviceToken ? { 'X-Service-Token': serviceToken } : {},
      signal: AbortSignal.timeout(OFFER_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    // A refused connection, a DNS failure or the timeout above all throw
    // from `fetch` itself rather than answering, so without this they left
    // as a bare TypeError/TimeoutError, missed the route's `instanceof`
    // check, and surfaced as an opaque 500 — pointing the operator at this
    // module when the problem is the one it was calling. 502 with the
    // reason is the same answer a non-OK response already produced.
    throw new OfferFetchError(502, `The ${source} is unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = text;
  }
  if (!res.ok) {
    const message =
      parsed && typeof parsed === 'object' && 'error' in parsed
        ? String((parsed as { error: unknown }).error)
        : `${what} could not be fetched (${res.status})`;
    throw new OfferFetchError(res.status, message);
  }
  return parsed;
}

/** POST to a peer module and insist on a 2xx — the answer matters to the caller. */
async function postToPeer(url: string, payload: unknown, source: string, serviceToken?: string): Promise<unknown> {
  refuseDotSegments(url, source);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(serviceToken ? { 'X-Service-Token': serviceToken } : {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(OFFER_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new OfferFetchError(502, `The ${source} is unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new OfferFetchError(res.status, parsed.error ?? `The ${source} answered ${res.status}`);
  return parsed;
}

function intentResult(intent: PaymentIntent): PaymentResult {
  return { id: intent.id, public_id: intent.public_id, status: intent.status, amount_minor: intent.amount_minor, amount_refunded_minor: intent.amount_refunded_minor, ...(intent.checkout_url ? { checkout_url: intent.checkout_url } : {}) };
}

function mailboxApi(options: { baseUrl: string; serviceToken: string }): MailboxApi {
  const hub = new IntegrationClient(options);
  const reader = new IntegrationClient({ ...options, timeoutMs: MAIL_READ_TIMEOUT_MS });
  return {
    connections: async () => (await hub.listMailboxes()).connections.map((c) => ({ id: c.id, name: c.name, account: c.external_account, status: c.status })),
    probe: (id) => reader.probeMailbox(id),
    fetch: (id, limit) => reader.fetchMail(id, { limit }),
    ack: async (id, uidvalidity, uids) => (await reader.ackMail(id, uidvalidity, uids)).acknowledged,
  };
}

/**
 * In German whatever DEFAULT_LANGUAGE says: the text of a level is the
 * company's own (Settings → Dunning) and is written in German from the start,
 * as is the letter this mail stands for (server/dunning.ts).
 */
const dunningMail = (info: DunningNoticeInfo): string =>
  ['Sehr geehrte Damen und Herren,', '', info.text, '', `Offener Betrag: ${info.claimedFormatted}`, `Rechnung: ${info.invoiceNumber}`].join('\n');

export function buildPlatform(cfg: PlatformConfig): PlatformHooks {
  const notify = cfg.notificationUrl
    ? new NotificationClient({ baseUrl: cfg.notificationUrl, serviceToken: cfg.serviceToken })
    : null;
  const files = cfg.filesUrl ? new FilesClient({ baseUrl: cfg.filesUrl, serviceToken: cfg.serviceToken }) : null;
  const audit = cfg.auditUrl ? new AuditClient({ baseUrl: cfg.auditUrl, serviceToken: cfg.serviceToken }) : null;
  const payments = cfg.paymentsUrl ? new PaymentsClient({ baseUrl: cfg.paymentsUrl, serviceToken: cfg.serviceToken }) : null;
  const numbers = cfg.numberUrl ? new NumberClient({ baseUrl: cfg.numberUrl, serviceToken: cfg.serviceToken }) : null;
  const customers = cfg.customersUrl
    ? new CustomersClient({ baseUrl: cfg.customersUrl, serviceToken: cfg.serviceToken })
    : null;
  const banking = cfg.bankingUrl ? new BankingClient({ baseUrl: cfg.bankingUrl, serviceToken: cfg.serviceToken }) : null;
  const bankingSubmit = cfg.bankingUrl
    ? new BankingClient({ baseUrl: cfg.bankingUrl, serviceToken: cfg.serviceToken, timeoutMs: SUBMIT_TIMEOUT_MS })
    : null;
  const bankConnection = cfg.bankConnection ?? 'main';
  const offersUrl = cfg.offersUrl ? cfg.offersUrl.replace(/\/+$/, '') : null;
  const ordersUrl = cfg.ordersUrl ? cfg.ordersUrl.replace(/\/+$/, '') : null;
  const procurementUrl = cfg.procurementUrl ? cfg.procurementUrl.replace(/\/+$/, '') : null;
  const timeTrackingUrl = cfg.timeTrackingUrl ? cfg.timeTrackingUrl.replace(/\/+$/, '') : null;
  // A vision model reading a scan takes far longer than any other call here.
  const reading = cfg.readingUrl ? new DocumentReadingClient({ baseUrl: cfg.readingUrl, serviceToken: cfg.serviceToken, timeoutMs: (cfg.readingTimeoutSeconds ?? 90) * 1000 }) : null;
  // The mailbox is read as a machine: PS-05 opens its mail routes to the service token, and to nothing less.
  const integration = cfg.integrationUrl && cfg.serviceToken ? { baseUrl: cfg.integrationUrl, serviceToken: cfg.serviceToken } : null;
  if (!notify && !files && !audit && !payments && !numbers && !customers && !banking && !offersUrl && !ordersUrl && !procurementUrl && !reading && !timeTrackingUrl && !integration) {
    return noopPlatform;
  }

  const channel = cfg.invoiceChannel ?? 'transactional-email';
  const numberScope = cfg.numberScope ?? 'invoice';

  let bucketReady = false;

  return {
    ...(integration && { mailbox: mailboxApi(integration) }),

    ...(files && {
      async archiveDocument(document: ArchivedDocument): Promise<ArchiveReceipt> {
        if (!bucketReady) {
          // PS-06 answers 404 to an object in a bucket nobody made.
          await files.createBucket(ARCHIVE_BUCKET).catch((err) => {
            if (!(err instanceof ServiceError) || err.status !== 409) throw err;
          });
          bucketReady = true;
        }
        try {
          const held = await files.put(ARCHIVE_BUCKET, document.filename, document.content, { content_type: document.contentType, retain_until: document.retainUntil });
          return { sha256: held.sha256, retainUntil: held.retain_until ?? null };
        } catch (err) {
          // Restored or replaced underneath: make the bucket again next time.
          if (err instanceof ServiceError && err.status === 404) bucketReady = false;
          throw err;
        }
      },
    }),

    async invoiceIssued(info: InvoiceIssuedInfo): Promise<void> {
      const tasks: Promise<unknown>[] = [];

      if (notify && info.customerEmail) {
        tasks.push(
          notify.send({
            channel,
            to: info.customerEmail,
            subject: t('Invoice {number}', { number: info.number }),
            // PS-03 carries no attachments: saying "attached" sent customers
            // looking for a file that was never there.
            body: t('Dear {customer},\n\nyour invoice {number} for {amount} has been issued.', { customer: info.customerName, number: info.number, amount: info.totalFormatted }),
          }),
        );
      }
      if (audit) {
        tasks.push(
          audit.record({
            actor: info.actor,
            action: 'invoice.issued',
            resource: `invoice:${info.number}`,
            after: { total: info.totalFormatted },
          }),
        );
      }

      // Best-effort: a downstream outage must never fail the local operation.
      const results = await Promise.allSettled(tasks);
      for (const r of results) {
        if (r.status === 'rejected') console.warn('[mod-04] platform hook failed:', r.reason);
      }
    },

    async nextInvoiceNumber(draw?: NumberDraw): Promise<string | null> {
      if (!numbers) return null;
      // Not best-effort: numbering is authoritative, so a failure is said
      // rather than silently falling back to the local counter.
      try {
        const n = await numbers.next(numberScope, draw && { date: draw.date, key: draw.key, used_through: draw.usedThrough });
        return n.formatted;
      } catch (err) {
        console.warn('[mod-04] PS-10 gave no invoice number:', err);
        if (err instanceof ServiceError && err.status === 409) throw new DomainError(409, `The number service refused: ${err.message}`);
        throw new DomainError(
          503,
          'The number service (PS-10) gave no number. The invoice is still a draft and nothing was issued — try again in a moment; a number already drawn for it is kept.',
        );
      }
    },

    async createPaymentIntent(info: PayInvoiceInfo): Promise<PaymentResult> {
      if (!payments) return null;
      const intent = await payments.createIntent({
        reference: `invoice:${info.number}`,
        amount_minor: info.amountMinor,
        currency: info.currency,
        idempotency_key: info.idempotencyKey,
      });
      return intentResult(intent);
    },

    async confirmPaymentIntent(intentId: number): Promise<PaymentResult> {
      if (!payments) return null;
      return intentResult(await payments.confirm(intentId));
    },

    async cancelPaymentIntent(intentId: number): Promise<PaymentResult> {
      if (!payments) return null;
      return intentResult(await payments.cancel(intentId));
    },

    async paymentIntentStatus(intentId: number): Promise<PaymentResult> {
      if (!payments) return null;
      return intentResult(await payments.getIntent(intentId));
    },

    async masterCustomers() {
      if (!customers) return null;
      try {
        const all: MasterParty[] = [];
        for (let offset = 0; ; ) {
          const page = await customers.list({ kind: 'customer', limit: 500, offset });
          all.push(...page.parties);
          offset += page.parties.length;
          if (page.parties.length === 0 || offset >= page.total) return all;
        }
      } catch (err) {
        console.warn('[mod-04] customer list failed:', err);
        return null;
      }
    },

    async resolveParty(info: PartyInfo): Promise<number | null> {
      if (!customers) return null;
      try {
        const { party } = await customers.resolve({
          name: info.name,
          email: info.email,
          vat_id: info.vatId,
          address_lines: info.addressLines,
          source: info.source,
          external_id: info.externalId,
        });
        return party.id;
      } catch (err) {
        console.warn('[mod-04] customer resolve failed:', err);
        return null;
      }
    },

    async linkParty(partyId: number, localCustomerId: number): Promise<void> {
      if (!customers) return;
      try {
        await customers.link(partyId, 'mod-04-invoice-billing', String(localCustomerId));
      } catch (err) {
        console.warn('[mod-04] customer link failed:', err);
      }
    },

    async fetchOffer(offerNumber: string): Promise<unknown | null> {
      if (!offersUrl) return null;
      return fetchTransfer(`${offersUrl}/api/offers/${encodeURIComponent(offerNumber)}/transfer`, `offer ${offerNumber}`, 'offer source', cfg.peerToken);
    },

    async fetchDeliveryNote(number: string): Promise<unknown | null> {
      if (!ordersUrl) return null;
      return fetchTransfer(`${ordersUrl}/api/delivery-notes/${encodeURIComponent(number)}/transfer`, `delivery note ${number}`, 'order source', cfg.peerToken);
    },

    tellOrders: ordersUrl
      ? async ({ number, action, invoiceId, actor }: SourceReportInfo) => {
          const route = action === 'billed' ? 'invoiced' : 'invoice-withdrawn';
          await postToPeer(
            `${ordersUrl}/api/delivery-notes/${encodeURIComponent(number)}/${route}`,
            { reference: `mod-04-invoice-billing:draft ${invoiceId}`, actor },
            'order source',
            cfg.peerToken,
          );
        }
      : undefined,

    tellOffers: offersUrl
      ? async ({ number, action, invoiceId, actor }: SourceReportInfo) => {
          await postToPeer(
            `${offersUrl}/api/offers/${encodeURIComponent(number)}/followups`,
            { kind: action === 'billed' ? 'billed' : 'bill_withdrawn', reference: `mod-04-invoice-billing:draft ${invoiceId}`, actor },
            'offer source',
            cfg.peerToken,
          );
        }
      : undefined,

    procurementConfigured: Boolean(procurementUrl),

    paymentsConfigured: payments !== null,
    expenseClaimsConfigured: Boolean(timeTrackingUrl),

    async listExpenseClaims(): Promise<unknown> {
      if (!timeTrackingUrl) throw new OfferFetchError(501, 'No time tracking is configured — set TIME_TRACKING_URL to pay expense claims');
      return fetchTransfer(`${timeTrackingUrl}/api/transfer/expense-claims`, 'the expense claims', 'time tracking module', cfg.peerToken);
    },

    async fetchExpenseClaim(number: string): Promise<unknown> {
      if (!timeTrackingUrl) throw new OfferFetchError(501, 'No time tracking is configured — set TIME_TRACKING_URL to pay expense claims');
      return fetchTransfer(`${timeTrackingUrl}/api/transfer/expense-claims/${encodeURIComponent(number)}`, `expense claim ${number}`, 'time tracking module', cfg.peerToken);
    },

    async expenseClaimHandedOver(info: { number: string; reference: string; actor: string }): Promise<void> {
      if (!timeTrackingUrl) throw new OfferFetchError(501, 'No time tracking is configured — set TIME_TRACKING_URL to pay expense claims');
      await postToPeer(`${timeTrackingUrl}/api/transfer/expense-claims/${encodeURIComponent(info.number)}/handed-over`, { reference: info.reference, actor: info.actor }, 'time tracking module', cfg.peerToken);
    },

    async expenseClaimPaid(info: { number: string; bill: string; reference: string; actor: string }): Promise<void> {
      if (!timeTrackingUrl) throw new OfferFetchError(501, 'No time tracking is configured — set TIME_TRACKING_URL to pay expense claims');
      await postToPeer(`${timeTrackingUrl}/api/transfer/expense-claims/${encodeURIComponent(info.number)}/paid`, { bill: info.bill, reference: info.reference, actor: info.actor }, 'time tracking module', cfg.peerToken);
    },

    async expenseClaimReturned(info: { number: string; bill: string; reference: string; reason: string | null; actor: string }): Promise<void> {
      if (!timeTrackingUrl) throw new OfferFetchError(501, 'No time tracking is configured — set TIME_TRACKING_URL to pay expense claims');
      await postToPeer(`${timeTrackingUrl}/api/transfer/expense-claims/${encodeURIComponent(info.number)}/payment-returned`, { bill: info.bill, reference: info.reference, reason: info.reason, actor: info.actor }, 'time tracking module', cfg.peerToken);
    },

    async matchInvoice(poNumber: string, invoicedNetCents: number, lines?: InvoicedLine[]): Promise<MatchVerdict> {
      if (!procurementUrl) throw new OfferFetchError(501, 'No procurement is configured — set PROCUREMENT_URL to match bills against purchase orders');
      let res: Response;
      try {
        res = await fetch(`${procurementUrl}/api/match`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(cfg.peerToken ? { 'X-Service-Token': cfg.peerToken } : {}) },
          body: JSON.stringify({ po_number: poNumber, invoiced_net_cents: invoicedNetCents, ...(lines && lines.length > 0 ? { lines } : {}) }),
          signal: AbortSignal.timeout(OFFER_FETCH_TIMEOUT_MS),
        });
      } catch (err) {
        throw new OfferFetchError(502, `The procurement module is unreachable: ${err instanceof Error ? err.message : String(err)}`);
      }
      const parsed = (await res.json().catch(() => ({}))) as MatchVerdict & { error?: string };
      if (!res.ok) throw new OfferFetchError(res.status, parsed.error ?? `The procurement module answered ${res.status}`);
      return parsed;
    },

    readingConfigured: Boolean(reading),

    async readInvoice(input: ReadInvoiceInput): Promise<InvoiceExtraction> {
      if (!reading) throw new OfferFetchError(501, 'No document reading is configured — set READING_URL to read bills from their documents');
      try {
        return await reading.readInvoice(input);
      } catch (err) {
        if (err instanceof ServiceError) {
          const message = (err.body as { error?: string } | null)?.error ?? err.message;
          throw new OfferFetchError(err.status >= 500 ? 502 : err.status, message);
        }
        throw new OfferFetchError(502, `Document reading is unreachable: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    async fetchSelf(): Promise<SelfParty | null> {
      if (!customers) return null;
      try {
        const { party } = await customers.self();
        return party;
      } catch (err) {
        console.warn('[mod-04] seller lookup failed, keeping the last known seller:', err);
        throw err;
      }
    },

    async offerBilled(info: OfferBilledInfo): Promise<void> {
      if (!audit) return;
      try {
        await audit.record({
          actor: info.actor,
          action: 'invoice.imported_from_offer',
          resource: `invoice:draft:${info.invoiceId}`,
          metadata: {
            offer_number: info.offerNumber,
            customer: info.customerName,
            total: info.totalFormatted,
          },
        });
      } catch (err) {
        console.warn('[mod-04] audit failed:', err);
      }
    },

    async dunningNoticeIssued(info: DunningNoticeInfo): Promise<void> {
      const tasks: Promise<unknown>[] = [];
      if (notify && info.customerEmail) {
        tasks.push(
          notify.send({
            channel,
            to: info.customerEmail,
            subject: `${info.levelName} – Rechnung ${info.invoiceNumber}`,
            body: dunningMail(info),
          }),
        );
      }
      if (audit) {
        tasks.push(
          audit.record({
            actor: info.actor,
            action: 'invoice.dunning_notice',
            resource: `invoice:${info.invoiceNumber}`,
            metadata: { level: info.levelName },
          }),
        );
      }
      for (const result of await Promise.allSettled(tasks)) {
        if (result.status === 'rejected') console.warn('[mod-04] dunning notice delivery failed:', result.reason);
      }
    },

    async creditNoteIssued(info: CreditNoteInfo): Promise<void> {
      if (!audit) return;
      try {
        await audit.record({
          actor: info.actor,
          action: 'invoice.credit_note',
          resource: `invoice:${info.invoiceNumber}`,
          metadata: { credit_note: info.number, total: info.totalFormatted, reason: info.reason },
        });
      } catch (err) {
        console.warn('[mod-04] audit failed:', err);
      }
    },

    async mcpEvent(info: { actor: string; action: string; resource: string; metadata?: Record<string, unknown> }): Promise<void> {
      if (!audit) return;
      try {
        await audit.record(info);
      } catch (err) {
        console.warn('[mod-04] audit failed:', err);
      }
    },
    async invoiceCancelled(info: InvoiceCancelledInfo): Promise<void> {
      if (!audit) return;
      try {
        await audit.record({
          actor: info.actor,
          action: 'invoice.cancelled',
          resource: `invoice:${info.number}`,
          metadata: { reason: info.reason },
        });
      } catch (err) {
        console.warn('[mod-04] audit failed:', err);
      }
    },

    async paymentRecorded(info: PaymentRecordedInfo): Promise<void> {
      if (!audit) return;
      try {
        await audit.record({
          actor: info.actor,
          action: 'invoice.payment_recorded',
          resource: `invoice:${info.invoiceNumber}`,
          metadata: { date: info.date, total: info.totalFormatted },
        });
      } catch (err) {
        console.warn('[mod-04] audit failed:', err);
      }
    },

    async paymentReversed(info: PaymentRecordedInfo & { kind: string; reason: string }): Promise<void> {
      if (!audit) return;
      try {
        await audit.record({
          actor: info.actor,
          action: 'invoice.payment_reversed',
          resource: `invoice:${info.invoiceNumber}`,
          metadata: { date: info.date, total: info.totalFormatted, kind: info.kind, reason: info.reason },
        });
      } catch (err) {
        console.warn('[mod-04] audit failed:', err);
      }
    },

    async matchReleased(info: { actor: string; billId: number; poNumber: string; reason: string }): Promise<void> {
      if (!audit) return;
      try {
        await audit.record({ actor: info.actor, action: 'bill.match_released', resource: `bill:${info.billId}`, metadata: { po_number: info.poNumber, reason: info.reason } });
      } catch (err) {
        console.warn('[mod-04] audit failed:', err);
      }
    },

    async creditorChanged(info: CreditorChangedInfo): Promise<void> {
      if (!audit) return;
      try {
        await audit.record({
          actor: info.actor,
          action: `creditor.${info.action}`,
          resource: `creditor:${info.creditorId}`,
          metadata: { fields: info.fields },
        });
      } catch (err) {
        console.warn('[mod-04] audit failed:', err);
      }
    },

    async settingsChanged(info: { actor: string; section: 'seller' | 'accounting' | 'dunning'; fields: string[] }): Promise<void> {
      if (!audit) return;
      try {
        await audit.record({
          actor: info.actor,
          action: `settings.${info.section}_changed`,
          resource: `settings:${info.section}`,
          metadata: { fields: info.fields },
        });
      } catch (err) {
        console.warn('[mod-04] audit failed:', err);
      }
    },

    async paymentRunEvent(info: PaymentRunEventInfo): Promise<void> {
      if (!audit) return;
      try {
        await audit.record({
          actor: info.actor,
          action: `payment_run.${info.event}`,
          resource: `payment-run:${info.messageId}`,
          metadata: {
            run_id: info.runId,
            transfers: info.count,
            total: info.totalFormatted,
            execution_date: info.executionDate,
          },
        });
      } catch (err) {
        console.warn('[mod-04] audit failed:', err);
      }
    },

    async submitPaymentRun(run: PaymentRunSubmission): Promise<BankOrderResult> {
      if (!banking) return null;
      // No BTF: PS-12 takes it from the connection's own bank profile. Which
      // Business Transaction Format a given bank wants is the operator's
      // business, decided once when they set the connection up with the bank's
      // documentation in front of them — not a constant compiled into a module
      // that only knows it has produced a pain.001.
      const submission = {
        connection: bankConnection,
        payload: Buffer.from(run.xml, 'utf8'),
        // The run's MsgId end to end: a double-click, a retry and a
        // resubmission all converge on one bank order — and PS-12 checks the
        // file's own MsgId as well, so even a lost key cannot pay twice.
        idempotencyKey: `payment-run:${run.messageId}`,
        actor: run.actor,
      };
      try {
        return bankOrder(await bankingSubmit!.submitOrder(submission));
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        if (neverConnected(err)) throw new PaymentNotSentError(msg(`the bank service cannot be reached (${why})`));
        // PS-12 records an order before it talks to the bank, so it can say
        // whether it got the file. If it cannot be asked either, the original
        // error stands, and the outcome is unknown.
        const known = await banking.findOrder(bankConnection, run.messageId).catch(() => {
          throw err;
        });
        if (known === null) throw new PaymentNotSentError(why);
        return bankOrder(known);
      }
    },

    async bankOrderStatus(orderId: string): Promise<BankOrderResult> {
      if (!banking) return null;
      return bankOrder(await banking.getOrder(orderId));
    },

    async findBankOrder(messageId: string): Promise<BankOrderResult | undefined> {
      if (!banking) return null;
      const order = await banking.findOrder(bankConnection, messageId);
      return order === null ? undefined : bankOrder(order);
    },

    async fetchBankBookings(range: BookingRange): Promise<BankBooking[] | null> {
      if (!banking) return null;
      // PS-12 answers one page per call. The matcher needs every booking in
      // the range — one it never sees is an invoice left open although paid —
      // so walk the pages until `total`, stopping early only at the caller's
      // own `limit`.
      const entries: Awaited<ReturnType<typeof banking.findEntries>>['entries'] = [];
      const cap = range.limit ?? Number.POSITIVE_INFINITY;
      for (let offset = 0; entries.length < cap; ) {
        const page = await banking.findEntries({
          connection: bankConnection,
          // Money IN only. A debit is a payment WE made, and the payment-run
          // machinery already knows about those.
          credit: true,
          // Reversals are asked for and filtered by the matcher rather than
          // hidden here, so an operator can see that one arrived.
          from: range.from,
          to: range.to,
          limit: Math.min(200, cap - entries.length),
          offset,
        });
        entries.push(...page.entries);
        offset += page.entries.length;
        if (page.entries.length === 0 || offset >= page.total) break;
      }
      // Mapped into THIS module's own shape. The matcher must not depend on
      // the platform's types — see shared/matching.ts.
      return entries.map((entry) => ({
        key: bookingKey({
          account_iban: entry.account_iban,
          account_servicer_ref: entry.account_servicer_ref,
          booking_date: entry.booking_date,
          // The exact string, never the converted number — a conversion that
          // failed would fold every such booking onto one identity.
          amount_text: entry.amount,
          credit: entry.credit,
          end_to_end_id: entry.end_to_end_id,
          seq: entry.seq,
          statement_id: entry.statement_id,
        }),
        amount_text: entry.amount,
        // PS-12 keeps the exact string the bank wrote and, beside it, that
        // amount times a hundred — deliberately not called "minor units",
        // because those need the currency's exponent. In euros it is cents,
        // and NULL where the bank sent something finer. Passed through as
        // null: defaulting to zero would say no money arrived.
        amount_cents: entry.amount_hundredths,
        currency: entry.currency,
        credit: entry.credit,
        reversal: entry.reversal,
        booking_date: entry.booking_date,
        counterparty_name: entry.counterparty_name,
        counterparty_iban: entry.counterparty_iban,
        batch_count: entry.batch_count,
        remittance: entry.remittance,
        creditor_reference: entry.creditor_reference,
        end_to_end_id: entry.end_to_end_id,
      }));
    },
  };
}
