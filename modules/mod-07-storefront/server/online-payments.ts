import { businessDate } from './business-date.js';
import type Database from 'better-sqlite3';
import { DomainError, followPartialRefunds, guestOrder, markPaid, nowIso, refundedCents, undoPayment } from './store.js';
import { msg } from '../shared/i18n.js';
import { fmtEur } from '../shared/money.js';
import type { PaymentResult, PlatformHooks } from './platform.js';
import type { OrderPayment as OrderPaymentView } from '../shared/types.js';

/**
 * Paying an order online through PS-08, and following the payment up.
 *
 * The customer pays on the provider's page and the money is noticed later, so
 * every intent is kept in `order_payments` BEFORE it is started — an answer
 * that gets lost can then still be asked for — and re-read from PS-08 on a
 * periodic tick and whenever the order is looked at. Marking paid stores the intent's
 * public id in `orders.payment_ref`, whose UNIQUE — and markPaid's own refusal
 * to pay a paid order — mean one intent pays one order once, however many
 * polls see it succeed.
 *
 * Opt-in and best-effort: with PAYMENTS_URL unset there are no rows and
 * nothing runs; a PS-08 outage during a poll leaves the row to be asked again
 * and never fails the read that triggered it.
 */

/** How often the server re-reads intents that have not settled yet. */
export const PAYMENT_POLL_MS = 60_000;

/** PS-08's statuses for money that was captured — a refund is a later, separate fact. */
const CAPTURED = new Set(['succeeded', 'partially_refunded', 'refunded']);

/**
 * Who `paid_by` names when PS-08 settles a checkout: the guest who paid. The
 * shop keeps no accounts, so the order itself is their identity; this
 * process noticing the money is not the person who paid it.
 */
export const CUSTOMER = msg('customer');

interface OrderPayment {
  id: number;
  order_id: number;
  intent_id: number;
  public_id: string;
  amount_cents: number;
  status: string;
  problem: string | null;
  refund_by: string | null;
  refund_pending_cents: number;
}

/** Recorded as who gave money back when PS-08 does not say which person did. */
const REFUND_ACTOR = msg('refund in PS-08');

export function orderPaymentsOf(db: Database.Database, orderId: number): OrderPaymentView[] {
  return db
    .prepare(
      `SELECT p.public_id, p.amount_cents, p.status, p.started_at, p.checked_at, p.problem, p.refund_by, p.refund_pending_cents,
              (o.payment_ref = p.public_id) AS booked
       FROM order_payments p JOIN orders o ON o.id = p.order_id
       WHERE p.order_id = ? ORDER BY p.id`,
    )
    .all(orderId)
    .map((row) => ({ ...(row as OrderPaymentView), booked: (row as { booked: number | null }).booked === 1 }));
}

/** Rows still owed an answer: not ended, not parked, their order not yet paid. */
function unsettled(db: Database.Database, orderId?: number): OrderPayment[] {
  return db
    .prepare(
      `SELECT p.* FROM order_payments p JOIN orders o ON o.id = p.order_id
       WHERE (@order IS NULL OR p.order_id = @order)
         AND p.problem IS NULL
         AND p.status NOT IN ('failed', 'canceled')
         -- Never started, or its payment page ran out: only another "pay"
         -- changes that. Asked about for two days all the same, for a start
         -- that landed although its answer never did.
         AND (p.status <> 'requires_payment' OR p.started_at > @recent)
         AND o.paid_at IS NULL
         -- Already given back: that this money arrived is not news.
         AND NOT EXISTS (SELECT 1 FROM order_refunds r WHERE r.payment_ref = p.public_id)
       ORDER BY p.id`,
    )
    .all({ order: orderId ?? null, recent: ago(2 * 86_400_000) }) as OrderPayment[];
}

const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

/** How long after it was collected a payment is still watched for a refund. */
const REFUND_WATCH_MS = 400 * 86_400_000;
/** How long an answer about refunds is good for — on the clock, when somebody opens the order, and once a refund is on its way. */
const REFUND_CHECK_MS = 6 * 3_600_000;
const REFUND_VIEW_MS = 5 * 60_000;

/** Captured payments whose money may have gone back since PS-08 was last asked. */
function refundable(db: Database.Database, orderId?: number): OrderPayment[] {
  return db
    .prepare(
      `SELECT p.* FROM order_payments p JOIN orders o ON o.id = p.order_id
       WHERE (@order IS NULL OR p.order_id = @order)
         AND p.status IN ('succeeded', 'partially_refunded')
         AND (o.payment_ref = p.public_id OR p.problem IS NOT NULL)
         AND p.started_at >= @since
         AND (p.refund_by IS NOT NULL OR p.checked_at < @stale)
       ORDER BY p.checked_at LIMIT 200`,
    )
    .all({ order: orderId ?? null, since: ago(REFUND_WATCH_MS), stale: ago(orderId === undefined ? REFUND_CHECK_MS : REFUND_VIEW_MS) }) as OrderPayment[];
}

/**
 * Ask PS-08 and fold its answer in; true when this call marked the order paid.
 *
 * Two of these can be under way at once — the tick and somebody pressing a
 * button — and the older answer may arrive last. What was recorded meanwhile
 * must not be "corrected" by it, so an answer about refunds only counts when
 * nothing about them was recorded since it was asked for.
 */
async function ask(db: Database.Database, row: OrderPayment, question: () => Promise<PaymentResult>): Promise<boolean> {
  const before = refundedCents(db, row.order_id);
  const intent = await question();
  return apply(db, rowOf(db, row.public_id), intent, refundedCents(db, row.order_id) === before);
}

function apply(db: Database.Database, row: OrderPayment, intent: PaymentResult, current = true): boolean {
  if (intent === null) return false;
  const pending = intent.amount_refund_pending_minor;
  db.prepare('UPDATE order_payments SET status = ?, checked_at = ?, refund_pending_cents = ? WHERE id = ?').run(intent.status, nowIso(), pending ?? 0, row.id);
  if (!CAPTURED.has(intent.status)) return false;
  return db.transaction(() => {
    const booked = book(db, row);
    // Given back in full, here or in the provider's own dashboard, ends the
    // payment; a part of it leaves the order paid.
    const order = db.prepare('SELECT payment_ref FROM orders WHERE id = ?').get(row.order_id) as { payment_ref: string | null };
    if (intent.status === 'refunded' && order.payment_ref === row.public_id) {
      undoPayment(db, row.order_id, {
        kind: 'refund',
        date: businessDate(),
        reference: row.public_id,
        actor: row.refund_by ?? REFUND_ACTOR,
      });
    }
    if (intent.status !== 'refunded' && current) {
      if (order.payment_ref === row.public_id && intent.amount_refunded_minor !== undefined) {
        followPartialRefunds(db, row.order_id, intent.amount_refunded_minor, row.public_id, row.refund_by ?? REFUND_ACTOR);
      }
      // Through, or refused: whoever asked is no longer waiting, and the next
      // refund is somebody else's.
      if (pending === 0) db.prepare('UPDATE order_payments SET refund_by = NULL WHERE id = ?').run(row.id);
    }
    return booked;
  })();
}

function book(db: Database.Database, row: OrderPayment): boolean {
  const order = db.prepare('SELECT payment_ref FROM orders WHERE id = ?').get(row.order_id) as { payment_ref: string | null };
  if (order.payment_ref === row.public_id) return false; // a racing poll got there first
  if (row.problem !== null || db.prepare('SELECT 1 FROM order_refunds WHERE payment_ref = ?').get(row.public_id)) return false;
  try {
    markPaid(db, row.order_id, CUSTOMER, { paymentRef: row.public_id });
    return true;
  } catch (err) {
    if (!(err instanceof DomainError)) throw err;
    // The money moved but the order no longer takes it — cancelled, or marked
    // paid by hand, while PS-08 was settling. Parked for a person (a refund):
    // retrying every minute would not change it.
    db.prepare('UPDATE order_payments SET problem = ? WHERE id = ?').run(err.message, row.id);
    console.warn(`[mod-07] PS-08 payment ${row.public_id} could not mark its order paid:`, err.message);
    return false;
  }
}

const rowOf = (db: Database.Database, publicId: string): OrderPayment =>
  db.prepare('SELECT * FROM order_payments WHERE public_id = ?').get(publicId) as OrderPayment;

export interface StartedPayment {
  status: string;
  public_id: string;
  /** Where to send the customer; null when there is nothing to do there (the mock, a debit on its way). */
  checkout_url: string | null;
}

/**
 * Let the customer pay an unpaid order online. Null when Payments is not
 * configured; throws when PS-08 does not take it — the checkout swallows that
 * (the order stands, unpaid), the "pay now" button shows it.
 *
 * Asked again while a page is still open it hands out the same one; after a
 * page ran out, or a payment failed, a new one.
 */
export async function startOrderPayment(db: Database.Database, platform: PlatformHooks, orderId: number, returnUrl: string): Promise<StartedPayment | null> {
  if (!platform.onlinePayments) return null;
  await reconcileOrder(db, platform, orderId);
  const order = guestOrder(db, orderId);
  if (order.status === 'cancelled') throw new DomainError(409, `Order ${order.ref} is cancelled`);
  if (order.payment_status !== 'unpaid') throw new DomainError(409, `Order ${order.ref} is ${order.payment_status}`);
  const amountMinor = order.totals.gross_cents;
  if (amountMinor <= 0) throw new DomainError(409, `Order ${order.ref} has nothing to pay`);

  const open = unsettled(db, orderId).find((row) => row.status === 'processing');
  if (open) {
    const intent = await platform.paymentIntentStatus(open.intent_id);
    if (intent?.status === 'processing') return { status: intent.status, public_id: intent.public_id, checkout_url: intent.checkout_url ?? null };
  }

  const { ended } = db.prepare(`SELECT COUNT(*) AS ended FROM order_payments WHERE order_id = ? AND status IN ('failed', 'canceled')`).get(orderId) as { ended: number };
  let intent = await platform.createPayment({
    ref: order.ref,
    amountMinor,
    currency: 'EUR',
    idempotencyKey: `order:${order.ref}:${amountMinor}:${ended + 1}`,
  });
  if (intent === null) return null;
  const at = nowIso();
  db.prepare(
    `INSERT INTO order_payments (order_id, intent_id, public_id, amount_cents, status, started_at, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (public_id) DO UPDATE SET status = excluded.status, checked_at = excluded.checked_at`,
  ).run(orderId, intent.id, intent.public_id, intent.amount_minor, intent.status, at, at);
  // A repeat may find it started already; only following it up is left then.
  if (intent.status === 'requires_payment') intent = (await platform.confirmPayment(intent.id, returnUrl)) ?? intent;
  apply(db, rowOf(db, intent.public_id), intent);
  return { status: intent.status, public_id: intent.public_id, checkout_url: intent.checkout_url ?? null };
}

/**
 * Before an order is cancelled or marked paid by hand: close the payment page
 * that may still be open, so nobody pays for it afterwards. Best-effort — a
 * payment that comes in all the same is parked for a refund, not lost.
 */
export async function closeOpenPayments(db: Database.Database, platform: PlatformHooks, orderId: number): Promise<void> {
  await reconcileOrder(db, platform, orderId);
  for (const row of unsettled(db, orderId)) {
    try {
      await ask(db, row, () => platform.cancelPayment(row.intent_id));
    } catch (err) {
      console.warn(`[mod-07] PS-08 payment ${row.public_id} could not be called off:`, (err as Error).message);
    }
  }
}

/**
 * Give an online payment back through PS-08 — `amount` of it, or all that is
 * left. The person who asked
 * is written down first: PS-08 may only know the outcome later, and the refund
 * is recorded under their name then. Returns true once it is through.
 */
export async function refundOrderPayment(db: Database.Database, platform: PlatformHooks, orderId: number, publicId: string, actor: string, amount?: number): Promise<boolean> {
  const row = db.prepare('SELECT * FROM order_payments WHERE order_id = ? AND public_id = ?').get(orderId, publicId) as OrderPayment | undefined;
  if (!row) throw new DomainError(404, 'Payment not found');
  if (!platform.onlinePayments) throw new DomainError(409, 'This was paid online, and Payments is not configured (set PAYMENTS_URL)');
  if (row.status !== 'succeeded' && row.status !== 'partially_refunded') throw new DomainError(409, `Payment ${publicId} is ${row.status} — nothing to give back`);
  if (row.refund_pending_cents > 0) throw new DomainError(409, `A refund of ${fmtEur(row.refund_pending_cents)} is still under way — wait for its outcome`);
  const { payment_ref } = db.prepare('SELECT payment_ref FROM orders WHERE id = ?').get(orderId) as { payment_ref: string | null };
  const given = payment_ref === publicId ? refundedCents(db, orderId) : 0;
  const left = row.amount_cents - given;
  if (amount !== undefined && (amount < 1 || amount > left)) {
    throw new DomainError(422, 'Validation failed', [{ field: 'amount_cents', message: `at most ${fmtEur(left)} can go back` }]);
  }
  const part = amount !== undefined && amount < left ? amount : undefined;
  // Asked again after a lost answer it is the same refund; after one that went
  // through, `given` has moved on and it is another one.
  const key = `order-refund:${publicId}${part === undefined ? (given === 0 ? '' : `:rest:${given}`) : `:${given}:${part}`}`;
  const askedBy = (who: string) => db.prepare('UPDATE order_payments SET refund_by = COALESCE(refund_by, ?) WHERE id = ?').run(who, row.id);
  askedBy(actor);
  let intent: PaymentResult = null;
  try {
    await ask(db, row, async () => {
      intent = await platform.refundPayment(row.intent_id, key, part);
      // The tick may have looked before PS-08 knew of it, and found nobody waiting.
      askedBy(row.refund_by ?? actor);
      return intent;
    });
  } catch (err) {
    if (err instanceof DomainError) throw err;
    // Asked again it is the same refund, whatever became of this one.
    throw new DomainError(502, `PS-08 Payments did not give the money back: ${(err as Error).message}`);
  }
  const answer = intent as PaymentResult;
  return part === undefined ? answer?.status === 'refunded' : answer?.amount_refund_pending_minor === 0;
}

/**
 * Ask PS-08 about every intent that has not settled (or one order's) and mark
 * paid what has. Returns how many orders it marked paid. Never throws for
 * PS-08: an unreachable service is asked again on the next tick.
 */
export async function reconcileOrderPayments(
  db: Database.Database,
  platform: PlatformHooks,
  opts: { orderId?: number } = {},
): Promise<number> {
  let paid = 0;
  for (const row of unsettled(db, opts.orderId)) {
    try {
      const settled = CAPTURED.has(row.status)
        ? apply(db, row, { id: row.intent_id, public_id: row.public_id, status: row.status, amount_minor: row.amount_cents })
        : await ask(db, row, () => platform.paymentIntentStatus(row.intent_id));
      if (settled) paid += 1;
    } catch (err) {
      console.warn(`[mod-07] PS-08 intent ${row.public_id} could not be read:`, err);
    }
  }
  // Money captured can go back for months, and only PS-08 knows.
  for (const row of refundable(db, opts.orderId)) {
    try {
      await ask(db, row, () => platform.paymentIntentStatus(row.intent_id));
    } catch (err) {
      console.warn(`[mod-07] PS-08 intent ${row.public_id} could not be read for refunds:`, err);
    }
  }
  return paid;
}

/**
 * The lazy half: before an order is shown, settle what PS-08 already knows.
 * Asks only when the order has an unsettled intent, so a standalone shop and
 * an order paid by hand cost no call.
 */
export async function reconcileOrder(db: Database.Database, platform: PlatformHooks, orderId: number): Promise<void> {
  if (unsettled(db, orderId).length === 0 && refundable(db, orderId).length === 0) return;
  await reconcileOrderPayments(db, platform, { orderId });
}

/** The periodic half. Overlapping runs are skipped, not queued. */
export function startOrderPaymentPolling(
  db: Database.Database,
  platform: PlatformHooks,
  intervalMs = PAYMENT_POLL_MS,
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    reconcileOrderPayments(db, platform)
      .catch((err) => console.warn('[mod-07] PS-08 reconciliation failed:', err))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
