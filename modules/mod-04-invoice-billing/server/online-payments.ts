import type Database from 'better-sqlite3';
import { DomainError, invoiceDetail, nowIso, recordPayment, reversePayment, todayIso } from './invoices.js';
import type { PaymentResult, PlatformHooks } from './platform.js';
import type { InvoiceDetail } from '../shared/types.js';
import { fmtEur } from '../shared/money.js';

/**
 * Collecting an invoice's open balance through PS-08 Payments — and, the part
 * that used to be missing, FOLLOWING IT UP.
 *
 * Most providers do not answer "succeeded" in the request that charged them:
 * the money settles later (PS-08's mock provider always answers `processing`).
 * A payment that is only booked when the first answer is `succeeded` is never
 * booked at all, so every intent started here is remembered in
 * `online_payments` and re-read from PS-08 on a periodic tick and whenever the
 * invoice is looked at. The booking is keyed on the intent's public id, and
 * the UNIQUE index on `payments.external_ref` makes booking the same intent
 * twice impossible — however many polls, ticks and reads see it succeed.
 *
 * Opt-in and best-effort like every platform hook: with PAYMENTS_URL unset
 * there are no rows and nothing runs, and a PS-08 outage during a poll leaves
 * the row to be asked again rather than failing the read that triggered it.
 */

/** How often the server re-reads intents that have not settled yet. */
export const PAYMENT_POLL_MS = 60_000;

/** PS-08's statuses for money that was captured — a refund is a later, separate fact. */
const CAPTURED = new Set(['succeeded', 'partially_refunded', 'refunded']);

export interface OnlinePayment {
  id: number;
  invoice_id: number;
  intent_id: number;
  public_id: string;
  amount_cents: number;
  started_by: string;
  started_at: string;
  status: string;
  checked_at: string;
  problem: string | null;
}

const refOf = (publicId: string): string => `ps08:${publicId}`;

export function onlinePaymentsOf(db: Database.Database, invoiceId: number): (OnlinePayment & { booked: boolean })[] {
  const rows = db
    .prepare('SELECT * FROM online_payments WHERE invoice_id = ? ORDER BY id')
    .all(invoiceId) as OnlinePayment[];
  const booked = db.prepare('SELECT 1 FROM payments WHERE external_ref = ?');
  return rows.map((row) => ({ ...row, booked: booked.get(refOf(row.public_id)) !== undefined }));
}

/** Rows still owed an answer: not ended, not booked, not parked on a problem. */
function unsettled(db: Database.Database, invoiceId?: number): OnlinePayment[] {
  return db
    .prepare(
      `SELECT o.* FROM online_payments o
       WHERE (@invoice IS NULL OR o.invoice_id = @invoice)
         AND o.problem IS NULL
         AND o.status NOT IN ('failed', 'canceled')
         -- Never started, or its payment page ran out: only a new "pay" changes
         -- that. Asked about for two days all the same, for a start that landed
         -- although its answer never did.
         AND (o.status <> 'requires_payment' OR o.started_at > @recent)
         AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.external_ref = 'ps08:' || o.public_id)
       ORDER BY o.id`,
    )
    .all({ invoice: invoiceId ?? null, recent: new Date(Date.now() - 2 * 86_400_000).toISOString() }) as OnlinePayment[];
}

/** How long after it was collected a payment is still watched for a refund. */
const REFUND_WATCH_DAYS = 400;
/** How long an answer about refunds is good for — on the clock, and when somebody opens the invoice. */
const REFUND_CHECK_MS = 6 * 3_600_000;
const REFUND_VIEW_MS = 5 * 60_000;

/** Booked payments whose money may have gone back since PS-08 was last asked. */
function refundable(db: Database.Database, now: Date, invoiceId?: number): OnlinePayment[] {
  const at = (ms: number) => new Date(now.getTime() - ms).toISOString();
  return db
    .prepare(
      `SELECT o.* FROM online_payments o
       WHERE (@invoice IS NULL OR o.invoice_id = @invoice)
         AND o.status IN ('succeeded', 'partially_refunded')
         AND o.started_at >= @since AND o.checked_at < @stale
         AND EXISTS (SELECT 1 FROM payments p WHERE p.external_ref = 'ps08:' || o.public_id)
       ORDER BY o.checked_at LIMIT 200`,
    )
    .all({ invoice: invoiceId ?? null, since: at(REFUND_WATCH_DAYS * 86_400_000), stale: at(invoiceId === undefined ? REFUND_CHECK_MS : REFUND_VIEW_MS) }) as OnlinePayment[];
}

function noteStatus(db: Database.Database, id: number, status: string): void {
  db.prepare('UPDATE online_payments SET status = ?, checked_at = ? WHERE id = ?').run(status, nowIso(), id);
}

/**
 * Book a captured intent as a payment, at most once.
 *
 * The person named is whoever pressed "pay", not this process: the poll that
 * noticed the money is not the one who asked for it.
 */
function book(db: Database.Database, row: OnlinePayment): boolean {
  // Checked first: a racing poll that already booked it would otherwise trip
  // the overpayment check below and park a payment that is perfectly booked.
  if (db.prepare('SELECT 1 FROM payments WHERE external_ref = ?').get(refOf(row.public_id))) return false;
  try {
    recordPayment(db, row.invoice_id, {
      date: todayIso(),
      amountCents: row.amount_cents,
      note: `PS-08 ${row.public_id}`,
      externalRef: refOf(row.public_id),
      actor: row.started_by,
    });
    return true;
  } catch (err) {
    // A concurrent poll booked it first: the index did its job.
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') return false;
    if (err instanceof DomainError) {
      // The money moved but the invoice no longer takes it — paid by hand or
      // cancelled while PS-08 was settling. Parked for a person (a refund, or
      // booking it elsewhere): retrying every minute would not change it.
      const detail = err.details?.map((d) => d.message).join('; ');
      db.prepare('UPDATE online_payments SET problem = ? WHERE id = ?').run(detail ? `${err.message}: ${detail}` : err.message, row.id);
      console.warn(`[mod-04] PS-08 payment ${row.public_id} could not be booked:`, err.message);
      return false;
    }
    throw err;
  }
}

/** Recorded as who gave the money back: PS-08 does not say which person did it. */
const REFUND_ACTOR = 'refund in PS-08';

/**
 * Take back on the invoice what PS-08 has refunded beyond what is already
 * taken back there — by an earlier poll, or by a person who entered it by hand.
 */
async function applyRefund(db: Database.Database, platform: PlatformHooks, row: OnlinePayment, refundedCents: number): Promise<void> {
  const payment = db.prepare('SELECT id, amount_cents FROM payments WHERE external_ref = ? AND invoice_id = ?').get(refOf(row.public_id), row.invoice_id) as
    | { id: number; amount_cents: number }
    | undefined;
  if (!payment) return;
  const { taken } = db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS taken FROM payment_reversals WHERE payment_id = ?').get(payment.id) as { taken: number };
  const amountCents = Math.min(refundedCents, payment.amount_cents) - taken;
  if (amountCents <= 0) return;
  const reason = `Refunded in PS-08 (${row.public_id})`;
  // Not before the payment, whose date is the day it was booked here.
  reversePayment(db, row.invoice_id, payment.id, { kind: 'returned', date: todayIso(), amountCents, reason, actor: REFUND_ACTOR });
  try {
    const number = (db.prepare('SELECT number FROM invoices WHERE id = ?').get(row.invoice_id) as { number: string }).number;
    await platform.paymentReversed?.({ invoiceNumber: number, date: todayIso(), totalFormatted: fmtEur(amountCents), kind: 'returned', reason, actor: REFUND_ACTOR });
  } catch (err) {
    console.warn('[mod-04] platform.paymentReversed failed:', err);
  }
}

/** Fold PS-08's answer in; true when THIS call booked the payment. */
async function apply(db: Database.Database, platform: PlatformHooks, row: OnlinePayment, intent: PaymentResult): Promise<boolean> {
  if (intent === null) return false;
  noteStatus(db, row.id, intent.status);
  if (!CAPTURED.has(intent.status)) return false;
  const booked = book(db, { ...row, status: intent.status });
  if (!booked) {
    await applyRefund(db, platform, row, intent.amount_refunded_minor ?? 0);
    return false;
  }
  // On the audit trail like a payment typed in by hand, under the same name.
  // Best-effort: the payment is booked whatever PS-07 says.
  try {
    const number = (db.prepare('SELECT number FROM invoices WHERE id = ?').get(row.invoice_id) as { number: string }).number;
    await platform.paymentRecorded?.({ invoiceNumber: number, date: todayIso(), totalFormatted: fmtEur(row.amount_cents), actor: row.started_by });
  } catch (err) {
    console.warn('[mod-04] platform.paymentRecorded failed:', err);
  }
  await applyRefund(db, platform, row, intent.amount_refunded_minor ?? 0);
  return true;
}

/**
 * Ask PS-08 about every intent that has not settled (or one invoice's), and
 * book what has. Returns how many were booked. Never throws for PS-08: an
 * unreachable service is asked again on the next tick.
 */
export async function reconcileOnlinePayments(
  db: Database.Database,
  platform: PlatformHooks,
  opts: { invoiceId?: number; now?: Date } = {},
): Promise<number> {
  let booked = 0;
  for (const row of unsettled(db, opts.invoiceId)) {
    let intent: PaymentResult;
    if (CAPTURED.has(row.status)) {
      // Already known to be captured (a crash between the answer and the
      // booking): there is nothing to ask.
      intent = {
        id: row.intent_id,
        public_id: row.public_id,
        status: row.status,
        amount_minor: row.amount_cents,
        ...(row.status === 'refunded' ? { amount_refunded_minor: row.amount_cents } : {}),
      };
    } else {
      try {
        intent = await platform.paymentIntentStatus(row.intent_id);
      } catch (err) {
        console.warn(`[mod-04] PS-08 intent ${row.public_id} could not be read:`, err);
        continue;
      }
    }
    if (await apply(db, platform, row, intent)) booked += 1;
  }
  // Money captured can go back for months, and only PS-08 knows: until it is
  // refunded in full, or too old to be, a booked payment is asked about again.
  for (const row of refundable(db, opts.now ?? new Date(), opts.invoiceId)) {
    try {
      await apply(db, platform, row, await platform.paymentIntentStatus(row.intent_id));
    } catch (err) {
      console.warn(`[mod-04] PS-08 intent ${row.public_id} could not be read for refunds:`, err);
    }
  }
  return booked;
}

/**
 * The lazy half: before an invoice is shown, settle what PS-08 already knows
 * about it. Only asks when the invoice has an unsettled intent, so a
 * standalone deployment and an invoice paid by hand cost no call.
 */
export async function reconcileInvoice(db: Database.Database, platform: PlatformHooks, invoiceId: number): Promise<void> {
  if (unsettled(db, invoiceId).length === 0 && refundable(db, new Date(), invoiceId).length === 0) return;
  await reconcileOnlinePayments(db, platform, { invoiceId });
}

/** The periodic half. Overlapping runs are skipped, not queued. */
export function startOnlinePaymentPolling(
  db: Database.Database,
  platform: PlatformHooks,
  intervalMs = PAYMENT_POLL_MS,
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    reconcileOnlinePayments(db, platform)
      .catch((err) => console.warn('[mod-04] PS-08 reconciliation failed:', err))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Start collecting an invoice's open balance.
 *
 * Two steps on purpose: the intent is CREATED first and only CONFIRMED — the
 * step that charges — after the open amount has been read again. Anything
 * that changed it while PS-08 was answering (a payment typed in, a credit
 * note) is refused with a 409 before money moves, instead of charging the old
 * amount and then failing to book it.
 *
 * The idempotency key names the open amount and the attempt: a double-click
 * converges on one intent; after a partial payment the next attempt is for a
 * different amount and gets a new key, where a fixed `invoice:<number>` key
 * was PS-08's 409 forever; after a failed or cancelled intent, a retry is a
 * fresh attempt rather than the dead intent again.
 */
export async function startOnlinePayment(
  db: Database.Database,
  platform: PlatformHooks,
  invoiceId: number,
  actor: string,
): Promise<{ payment: PaymentResult; invoice: InvoiceDetail } | null> {
  payable(db, invoiceId);
  // What PS-08 already knows first: an earlier attempt that has settled
  // meanwhile must count before deciding whether there is anything to pay.
  await reconcileInvoice(db, platform, invoiceId);
  const before = payable(db, invoiceId);
  const pending = unsettled(db, invoiceId).find((row) => row.status === 'processing');
  if (pending) {
    // A page nobody has paid on yet is not a payment under way: the same page
    // is handed out again, or — the open amount has changed — closed first, so
    // that never two of them can be paid.
    const current = await viaPs08(() => platform.paymentIntentStatus(pending.intent_id));
    if (current?.status !== 'processing' || !current.checkout_url) {
      throw new DomainError(409, `A payment of ${pending.amount_cents} cents (${pending.public_id}) is still processing`);
    }
    if (pending.amount_cents === before.open_cents) return { payment: current, invoice: before };
    const closed = await viaPs08(() => platform.cancelPaymentIntent(pending.intent_id));
    if (closed) noteStatus(db, pending.id, closed.status);
  }
  const ended = (
    db
      .prepare(`SELECT COUNT(*) AS n FROM online_payments WHERE invoice_id = ? AND status IN ('failed', 'canceled')`)
      .get(invoiceId) as { n: number }
  ).n;

  const intent = await viaPs08(() =>
    platform.createPaymentIntent({
      number: before.number!,
      amountMinor: before.open_cents,
      currency: 'EUR',
      idempotencyKey: `invoice:${before.number}:${before.open_cents}:${ended + 1}`,
    }),
  );
  if (intent === null) return null;

  // Re-read after the await: this is the last moment nothing has been charged.
  const now = invoiceDetail(db, invoiceId);
  if (now.status !== before.status || now.open_cents !== before.open_cents) {
    throw new DomainError(
      409,
      `The invoice changed while the payment was being prepared (${before.open_cents} → ${now.open_cents} cents open, ${now.status}) — nothing was charged, try again`,
    );
  }

  const at = nowIso();
  db.prepare(
    `INSERT INTO online_payments (invoice_id, intent_id, public_id, amount_cents, started_by, started_at, status, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (public_id) DO UPDATE SET status = excluded.status, checked_at = excluded.checked_at`,
  ).run(invoiceId, intent.id, intent.public_id, intent.amount_minor, actor, at, intent.status, at);
  const row = db.prepare('SELECT * FROM online_payments WHERE public_id = ?').get(intent.public_id) as OnlinePayment;

  // A retry of an attempt whose confirm already landed finds the intent past
  // `requires_payment`: confirming again would be PS-08's 422, and following
  // it up is all that is left to do.
  let result: PaymentResult = intent;
  if (intent.status === 'requires_payment') {
    // Not swallowed: if PS-08 fails here the person must hear it. The row is
    // kept, so a confirm that did land after all is still found by the poll.
    result = await viaPs08(() => platform.confirmPaymentIntent(intent.id));
  }
  await apply(db, platform, row, result);
  return { payment: result, invoice: invoiceDetail(db, invoiceId) };
}

function payable(db: Database.Database, invoiceId: number): InvoiceDetail {
  const detail = invoiceDetail(db, invoiceId);
  const errors: { field: string; message: string }[] = [];
  if (detail.status !== 'sent') errors.push({ field: 'status', message: 'Only a sent, unpaid invoice can be paid' });
  else if (detail.open_cents <= 0) errors.push({ field: 'status', message: 'Invoice has no open balance' });
  if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);
  return detail;
}

/**
 * A PS-08 failure while starting a payment, as a 502 that says so. Left
 * alone, the client's ServiceError carries PS-08's own 4xx status and would
 * read as the CALLER's mistake (or as a bad JSON body).
 */
async function viaPs08<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw new DomainError(502, `PS-08 Payments did not take the payment: ${err instanceof Error ? err.message : String(err)}`);
  }
}
