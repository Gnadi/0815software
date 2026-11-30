import type Database from 'better-sqlite3';
import { DomainError, markPaid, nowIso } from './store.js';
import type { PaymentResult, PlatformHooks } from './platform.js';

/**
 * Following a checkout's PS-08 payment up after the checkout has answered.
 *
 * Most providers do not settle in the request that charged them (PS-08's mock
 * provider always answers `processing`). An order marked paid only on a
 * synchronous `succeeded` stays unpaid forever, so every intent a checkout
 * starts is kept in `order_payments` and re-read from PS-08 on a periodic
 * tick and whenever the order is looked at. Marking paid stores the intent's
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
export const CUSTOMER = 'customer';

interface OrderPayment {
  id: number;
  order_id: number;
  intent_id: number;
  public_id: string;
  amount_cents: number;
  status: string;
  problem: string | null;
}

export function orderPaymentsOf(db: Database.Database, orderId: number) {
  return db
    .prepare(
      `SELECT p.public_id, p.amount_cents, p.status, p.started_at, p.checked_at, p.problem,
              (o.payment_ref = p.public_id) AS booked
       FROM order_payments p JOIN orders o ON o.id = p.order_id
       WHERE p.order_id = ? ORDER BY p.id`,
    )
    .all(orderId)
    .map((row) => ({ ...(row as Record<string, unknown>), booked: (row as { booked: number | null }).booked === 1 }));
}

/** Rows still owed an answer: not ended, not parked, their order not yet paid. */
function unsettled(db: Database.Database, orderId?: number): OrderPayment[] {
  return db
    .prepare(
      `SELECT p.* FROM order_payments p JOIN orders o ON o.id = p.order_id
       WHERE (@order IS NULL OR p.order_id = @order)
         AND p.problem IS NULL
         AND p.status NOT IN ('failed', 'canceled')
         AND o.paid_at IS NULL
       ORDER BY p.id`,
    )
    .all({ order: orderId ?? null }) as OrderPayment[];
}

/** Fold PS-08's answer in; true when this call marked the order paid. */
function apply(db: Database.Database, row: OrderPayment, intent: PaymentResult): boolean {
  if (intent === null) return false;
  if (intent.status !== row.status) {
    db.prepare('UPDATE order_payments SET status = ?, checked_at = ? WHERE id = ?').run(intent.status, nowIso(), row.id);
  }
  if (!CAPTURED.has(intent.status)) return false;
  const order = db.prepare('SELECT paid_at, payment_ref FROM orders WHERE id = ?').get(row.order_id) as {
    paid_at: string | null;
    payment_ref: string | null;
  };
  if (order.payment_ref === row.public_id) return false; // a racing poll got there first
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

/** Remember what checkout's payment call answered, and act on it. */
export function recordCheckoutPayment(db: Database.Database, orderId: number, intent: NonNullable<PaymentResult>): void {
  const at = nowIso();
  db.prepare(
    `INSERT INTO order_payments (order_id, intent_id, public_id, amount_cents, status, started_at, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (public_id) DO UPDATE SET status = excluded.status, checked_at = excluded.checked_at`,
  ).run(orderId, intent.id, intent.public_id, intent.amount_minor, intent.status, at, at);
  apply(db, db.prepare('SELECT * FROM order_payments WHERE public_id = ?').get(intent.public_id) as OrderPayment, intent);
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
    let intent: PaymentResult;
    try {
      intent = CAPTURED.has(row.status)
        ? { id: row.intent_id, public_id: row.public_id, status: row.status, amount_minor: row.amount_cents }
        : await platform.paymentIntentStatus(row.intent_id);
    } catch (err) {
      console.warn(`[mod-07] PS-08 intent ${row.public_id} could not be read:`, err);
      continue;
    }
    if (apply(db, row, intent)) paid += 1;
  }
  return paid;
}

/**
 * The lazy half: before an order is shown, settle what PS-08 already knows.
 * Asks only when the order has an unsettled intent, so a standalone shop and
 * an order paid by hand cost no call.
 */
export async function reconcileOrder(db: Database.Database, platform: PlatformHooks, orderId: number): Promise<void> {
  if (unsettled(db, orderId).length === 0) return;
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
