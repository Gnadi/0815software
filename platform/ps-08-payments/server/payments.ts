import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { nowIso } from './auth.js';
import { DomainError } from './errors.js';
import { ProviderRejected, type PaymentProvider, type PaymentState, type RefundRequest, type RefundState } from './providers/index.js';
import type { StripeNews } from './providers/stripe.js';
import type {
  IntentEvent,
  IntentStatus,
  LedgerEntry,
  PaymentIntent,
  PaymentIntentDetail,
} from '../shared/types.js';

interface IntentRow {
  id: number;
  public_id: string;
  reference: string;
  provider: string;
  amount_minor: number;
  currency: string;
  idempotency_key: string | null;
  /** The machine that created it; null when a person did. */
  caller: string | null;
  description: string | null;
  provider_ref: string | null;
  provider_payment_ref: string | null;
  checkout_url: string | null;
  checkout_expires_at: string | null;
  checked_at: string | null;
  created_at: string;
}

interface RefundRow {
  id: number;
  intent_id: number;
  amount_minor: number;
  idempotency_key: string | null;
  provider_ref: string | null;
  checked_at: string | null;
  created_at: string;
}

interface EventRow {
  id: number;
  intent_id: number;
  type: string;
  amount_minor: number | null;
  meta: string;
  created_at: string;
}

function eventsOf(db: Database.Database, intentId: number): EventRow[] {
  return db.prepare('SELECT * FROM intent_events WHERE intent_id = ? ORDER BY id').all(intentId) as EventRow[];
}

function appendEvent(
  db: Database.Database,
  intentId: number,
  type: string,
  now: number,
  amountMinor: number | null = null,
  meta: Record<string, unknown> = {},
): void {
  db.prepare('INSERT INTO intent_events (intent_id, type, amount_minor, meta, created_at) VALUES (?, ?, ?, ?, ?)').run(
    intentId,
    type,
    amountMinor,
    JSON.stringify(meta),
    nowIso(now),
  );
}

function ledgerEntry(
  db: Database.Database,
  intentId: number,
  direction: 'credit' | 'debit',
  amountMinor: number,
  reason: string,
  now: number,
): void {
  db.prepare(
    'INSERT INTO ledger_entries (intent_id, direction, amount_minor, reason, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(intentId, direction, amountMinor, reason, nowIso(now));
}

export interface Folded {
  status: IntentStatus;
  refunded: number;
  /** Asked for, outcome not known yet: spoken for, but not refunded. */
  refundPending: number;
}

const refundIdOf = (e: { meta: string }): number | null => {
  const id = (JSON.parse(e.meta) as { refund?: unknown }).refund;
  return typeof id === 'number' ? id : null;
};

/** Fold the append-only event stream into a status + refund totals. */
export function foldStatus(events: EventRow[], amountMinor: number): Folded {
  let refunded = 0;
  let succeeded = false;
  let processing = false;
  let failed = false;
  let canceled = false;
  const pending = new Map<number, number>();
  for (const e of events) {
    const refund = refundIdOf(e);
    if (e.type === 'processing') processing = true;
    // Started and come to nothing, with nothing paid: it may be started again.
    else if (e.type === 'confirm_failed' || e.type === 'checkout_expired') processing = false;
    else if (e.type === 'succeeded') succeeded = true;
    else if (e.type === 'failed') failed = true;
    else if (e.type === 'canceled') canceled = true;
    else if (e.type === 'refund_requested' && refund !== null) pending.set(refund, e.amount_minor ?? 0);
    else if (e.type === 'refund_failed' && refund !== null) pending.delete(refund);
    else if (e.type === 'refund_returned') refunded -= e.amount_minor ?? 0;
    else if (e.type === 'refunded') {
      refunded += e.amount_minor ?? 0;
      if (refund !== null) pending.delete(refund);
    }
  }
  const refundPending = [...pending.values()].reduce((a, b) => a + b, 0);
  const status = ((): IntentStatus => {
    // Money that arrived outranks everything recorded before it did.
    if (succeeded) return refunded >= amountMinor ? 'refunded' : refunded > 0 ? 'partially_refunded' : 'succeeded';
    if (canceled) return 'canceled';
    if (failed) return 'failed';
    return processing ? 'processing' : 'requires_payment';
  })();
  return { status, refunded, refundPending };
}

const foldOf = (db: Database.Database, row: IntentRow): Folded => foldStatus(eventsOf(db, row.id), row.amount_minor);

function mapIntent(db: Database.Database, row: IntentRow, events: EventRow[] = eventsOf(db, row.id)): PaymentIntent {
  const { status, refunded, refundPending } = foldStatus(events, row.amount_minor);
  const page = status === 'processing' ? row.checkout_url : null;
  return {
    id: row.id,
    public_id: row.public_id,
    reference: row.reference,
    provider: row.provider,
    amount_minor: row.amount_minor,
    currency: row.currency,
    status,
    amount_refunded_minor: refunded,
    amount_refund_pending_minor: refundPending,
    checkout_url: page,
    checkout_expires_at: page === null ? null : row.checkout_expires_at,
    created_at: row.created_at,
  };
}

export function intentDetail(db: Database.Database, row: IntentRow): PaymentIntentDetail {
  const events = eventsOf(db, row.id).map(
    (e): IntentEvent => ({ id: e.id, type: e.type, amount_minor: e.amount_minor, created_at: e.created_at }),
  );
  const ledger = db.prepare('SELECT * FROM ledger_entries WHERE intent_id = ? ORDER BY id').all(row.id) as LedgerEntry[];
  return { ...mapIntent(db, row), events, ledger };
}

export function getIntentRow(db: Database.Database, id: number): IntentRow {
  const row = db.prepare('SELECT * FROM payment_intents WHERE id = ?').get(id) as IntentRow | undefined;
  if (!row) throw new DomainError(404, 'Payment intent not found');
  return row;
}

export function getByPublicId(db: Database.Database, publicId: string): IntentRow | undefined {
  return db.prepare('SELECT * FROM payment_intents WHERE public_id = ?').get(publicId) as IntentRow | undefined;
}

const CURRENCY_RE = /^[A-Za-z]{3}$/;

/** Create an intent. Idempotent on idempotency_key; a replay with a different amount is a 409. */
export function createIntent(
  db: Database.Database,
  opts: { reference: string; amountMinor: number; currency: string; provider: string; idempotencyKey: string | null; description?: string | null; caller?: string | null },
  now = Date.now(),
): { row: IntentRow; created: boolean } {
  if (!Number.isInteger(opts.amountMinor) || opts.amountMinor <= 0) {
    throw new DomainError(422, 'Validation failed', [{ field: 'amount_minor', message: 'must be a positive integer' }]);
  }
  if (!CURRENCY_RE.test(opts.currency)) {
    throw new DomainError(422, 'Validation failed', [{ field: 'currency', message: 'must be a 3-letter code' }]);
  }
  if (opts.idempotencyKey) {
    const existing = db
      .prepare('SELECT * FROM payment_intents WHERE idempotency_key = ?')
      .get(opts.idempotencyKey) as IntentRow | undefined;
    if (existing) {
      if (existing.amount_minor !== opts.amountMinor || existing.currency !== opts.currency.toUpperCase()) {
        throw new DomainError(409, 'Idempotency key already used with a different amount/currency');
      }
      return { row: existing, created: false };
    }
  }
  const publicId = `pi_${randomBytes(10).toString('hex')}`;
  const info = db
    .prepare(
      `INSERT INTO payment_intents (public_id, reference, provider, amount_minor, currency, idempotency_key, description, caller, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(publicId, opts.reference, opts.provider, opts.amountMinor, opts.currency.toUpperCase(), opts.idempotencyKey, opts.description ?? null, opts.caller ?? null, nowIso(now));
  const id = Number(info.lastInsertRowid);
  appendEvent(db, id, 'created', now);
  return { row: getIntentRow(db, id), created: true };
}

/** Mark a succeeded settlement: append the event and credit the ledger, once and together. */
function settle(db: Database.Database, row: IntentRow, now: number): boolean {
  return db.transaction(() => {
    const { status } = foldOf(db, row);
    if (status === 'succeeded' || status === 'refunded' || status === 'partially_refunded') return false; // already settled
    appendEvent(db, row.id, 'succeeded', now);
    ledgerEntry(db, row.id, 'credit', row.amount_minor, 'capture', now);
    return true;
  })();
}

/**
 * Take in where the provider says a payment stands — the same way whether it
 * was told to us (a webhook), asked for (the tick) or answered at once.
 * Everything here may arrive twice, late or out of order.
 */
export function applyPayment(db: Database.Database, publicId: string, news: PaymentState, now = Date.now()): boolean {
  return db.transaction(() => {
    const row = getByPublicId(db, publicId);
    if (!row) return false;
    if (news.state === 'paid') {
      const amountOk = news.amountMinor === undefined || news.amountMinor === null || news.amountMinor === row.amount_minor;
      const currencyOk = !news.currency || news.currency.toUpperCase() === row.currency;
      if (!amountOk || !currencyOk) {
        // Booking the asked-for sum over a different paid one would be a lie in
        // the ledger; the intent stays open and shows in payments_processing_intents.
        console.error(`[ps-08] ${publicId}: the provider reports ${news.amountMinor} ${news.currency}, asked for ${row.amount_minor} ${row.currency} — not booked`);
        return false;
      }
      db.prepare('UPDATE payment_intents SET provider_payment_ref = COALESCE(?, provider_payment_ref), checkout_url = NULL, checked_at = ? WHERE id = ?').run(
        news.paymentRef ?? null,
        nowIso(now),
        row.id,
      );
      settle(db, row, now);
      return true;
    }
    // Only money outlives the page it was paid on: an old page running out
    // says nothing about the one that is open now.
    if (news.providerRef !== undefined && row.provider_ref !== null && news.providerRef !== row.provider_ref) return true;
    const open = news.state === 'open';
    db.prepare(
      `UPDATE payment_intents SET provider_payment_ref = COALESCE(?, provider_payment_ref), checkout_url = ?, checkout_expires_at = ?, checked_at = ? WHERE id = ?`,
    ).run(news.paymentRef ?? null, open ? (news.checkoutUrl ?? null) : null, open ? (news.checkoutExpiresAt ?? null) : null, nowIso(now), row.id);
    if (foldOf(db, row).status === 'processing') {
      if (news.state === 'failed') appendEvent(db, row.id, 'failed', now);
      if (news.state === 'expired') appendEvent(db, row.id, 'checkout_expired', now);
    }
    return true;
  })();
}

/** Intents whose start is being asked for right now, in this process. */
const starting = new Set<string>();
const refunding = new Set<string>();
const inFlight = (db: Database.Database, id: number): string => `${db.name}#${id}`;

/**
 * Start a payment with its provider. Mock → processing; Stripe → processing,
 * with the page the customer pays on in `checkout_url`.
 *
 * Starting charges nobody, so a start that was refused OR never answered simply
 * did not happen: the intent goes back to `requires_payment` and the next
 * attempt is a new one. (A page Stripe did open meanwhile has an address
 * nobody was given.)
 */
export async function confirmIntent(
  db: Database.Database,
  provider: PaymentProvider,
  row: IntentRow,
  now = Date.now(),
  urls: { returnUrl?: string | null; cancelUrl?: string | null } = {},
): Promise<void> {
  const attempt = db.transaction(() => {
    const { status } = foldOf(db, row);
    if (status !== 'requires_payment') throw new DomainError(422, `Cannot confirm an intent that is ${status}`);
    appendEvent(db, row.id, 'processing', now);
    db.prepare('UPDATE payment_intents SET provider_ref = NULL, checkout_url = NULL, checkout_expires_at = NULL, checked_at = NULL WHERE id = ?').run(row.id);
    return (db.prepare(`SELECT COUNT(*) AS n FROM intent_events WHERE intent_id = ? AND type = 'processing'`).get(row.id) as { n: number }).n;
  })();
  const key = inFlight(db, row.id);
  starting.add(key);
  try {
    const started = await provider.confirm({
      public_id: row.public_id,
      reference: row.reference,
      description: row.description,
      amount_minor: row.amount_minor,
      currency: row.currency,
      attempt,
      returnUrl: urls.returnUrl ?? null,
      cancelUrl: urls.cancelUrl ?? null,
    });
    db.transaction(() => {
      if (started.providerRef !== undefined) {
        db.prepare('UPDATE payment_intents SET provider_ref = ? WHERE id = ?').run(started.providerRef, row.id);
        applyPayment(db, row.public_id, started, now);
      } else if (started.state === 'paid') settle(db, row, now);
    })();
  } catch (err) {
    appendEvent(db, row.id, 'confirm_failed', now, null, { reason: (err as Error).message });
    console.warn(`[ps-08] ${row.public_id} could not be started with ${provider.name}:`, (err as Error).message);
    throw new DomainError(
      502,
      err instanceof ProviderRejected
        ? `The payment provider refused: ${err.message}`
        : 'The payment provider did not answer. Nothing was charged — try again.',
    );
  } finally {
    starting.delete(key);
  }
}

/**
 * Withdraw a payment nobody has made. For one whose page is open the provider
 * decides: when the customer was quicker, the payment stands and this is a 409.
 */
export async function cancelIntent(db: Database.Database, provider: PaymentProvider, row: IntentRow, now = Date.now()): Promise<void> {
  const before = foldOf(db, row).status;
  if (before === 'canceled') return;
  if (before !== 'requires_payment' && before !== 'processing') throw new DomainError(409, `Cannot cancel an intent that is ${before}`);
  if (before === 'processing') {
    if (row.provider_ref === null || !provider.cancel) throw new DomainError(409, 'This payment is already on its way');
    try {
      await provider.cancel(row.provider_ref);
    } catch (err) {
      await syncIntent(db, provider, row, now).catch(() => undefined);
      const after = foldOf(db, row).status;
      if (after === 'requires_payment') {
        appendEvent(db, row.id, 'canceled', now);
        return;
      }
      if (err instanceof ProviderRejected) throw new DomainError(409, `The payment can no longer be withdrawn (${after})`);
      throw new DomainError(502, 'The payment provider did not answer — the payment may still be made');
    }
  }
  db.transaction(() => {
    // The webhook may have been quicker than the answer to our own call.
    const { status } = foldOf(db, row);
    if (status !== 'requires_payment' && status !== 'processing') return;
    appendEvent(db, row.id, 'canceled', now);
    db.prepare('UPDATE payment_intents SET checkout_url = NULL, checkout_expires_at = NULL WHERE id = ?').run(row.id);
  })();
}

/** Settle every mock intent that is still processing (drives async settlement). */
export function settleProcessing(db: Database.Database, now = Date.now()): number {
  let settled = 0;
  for (const row of processingRows(db, 'mock')) if (settle(db, row, now)) settled++;
  return settled;
}

/** Intents that are processing, oldest first: the last status event decides, and it is indexed by intent. */
function processingRows(db: Database.Database, provider: string): IntentRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM payment_intents pi WHERE provider = ?
         AND (SELECT type FROM intent_events e WHERE e.intent_id = pi.id ORDER BY e.id DESC LIMIT 1) = 'processing'
       ORDER BY id`,
    )
    .all(provider) as IntentRow[];
  return rows.filter((row) => foldOf(db, row).status === 'processing');
}

/** A start that has been without an answer this long died with the process that made it. */
const START_LOST_MS = 5 * 60_000;

/** Ask the provider where one processing payment stands. */
export async function syncIntent(db: Database.Database, provider: PaymentProvider, row: IntentRow, now = Date.now()): Promise<void> {
  if (!provider.lookupPayment || foldOf(db, row).status !== 'processing') return;
  if (row.provider_ref === null) {
    const { at } = db.prepare(`SELECT MAX(created_at) AS at FROM intent_events WHERE intent_id = ? AND type = 'processing'`).get(row.id) as { at: string };
    if (!starting.has(inFlight(db, row.id)) && now - Date.parse(at) > START_LOST_MS) {
      appendEvent(db, row.id, 'confirm_failed', now, null, { reason: 'the start was never answered' });
    }
    return;
  }
  applyPayment(db, row.public_id, await provider.lookupPayment(row.provider_ref), now);
}

/** Refundable: what was captured, less what went back or is on its way back. */
function claimRefund(db: Database.Database, row: IntentRow, amountMinor: number | undefined, idempotencyKey: string | null, now: number): RefundRow {
  return db.transaction(() => {
    const { status, refunded, refundPending } = foldOf(db, row);
    if (status !== 'succeeded' && status !== 'partially_refunded') {
      throw new DomainError(422, `Only a captured payment can be refunded (status ${status})`);
    }
    const remaining = row.amount_minor - refunded - refundPending;
    if (remaining <= 0) throw new DomainError(409, 'A refund of the whole balance is already on its way');
    const claimed = amountMinor ?? remaining;
    if (!Number.isInteger(claimed) || claimed <= 0) {
      throw new DomainError(422, 'Validation failed', [{ field: 'amount_minor', message: 'must be a positive integer' }]);
    }
    if (claimed > remaining) throw new DomainError(422, `Refund exceeds the refundable balance (${remaining})`);
    return addRefund(db, row.id, claimed, idempotencyKey, null, now);
  })();
}

function addRefund(db: Database.Database, intentId: number, amountMinor: number, key: string | null, providerRef: string | null, now: number): RefundRow {
  const info = db
    .prepare('INSERT INTO refunds (intent_id, amount_minor, idempotency_key, provider_ref, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(intentId, amountMinor, key, providerRef, nowIso(now));
  const refund = db.prepare('SELECT * FROM refunds WHERE id = ?').get(info.lastInsertRowid) as RefundRow;
  appendEvent(db, intentId, 'refund_requested', now, amountMinor, { refund: refund.id });
  return refund;
}

/** The last thing that happened to a refund; null for one from before refunds were kept as rows. */
function refundStage(db: Database.Database, refundId: number): string | null {
  const row = db.prepare(`SELECT type FROM intent_events WHERE json_extract(meta, '$.refund') = ? ORDER BY id DESC LIMIT 1`).get(refundId) as
    | { type: string }
    | undefined;
  return row?.type ?? null;
}

/**
 * Take in where a refund stands. The debit is written when — and only when —
 * the provider says the money went back; one that comes back later (the card
 * was closed) is a credit of its own, not an erased debit.
 */
function applyRefund(db: Database.Database, refundId: number, news: RefundState, now: number): void {
  db.transaction(() => {
    const refund = db.prepare('SELECT * FROM refunds WHERE id = ?').get(refundId) as RefundRow;
    db.prepare('UPDATE refunds SET provider_ref = COALESCE(provider_ref, ?), checked_at = ? WHERE id = ?').run(news.providerRef ?? null, nowIso(now), refundId);
    const stage = refundStage(db, refundId);
    const meta = { refund: refundId, ...(news.reason ? { reason: news.reason } : {}) };
    if (news.state === 'succeeded' && stage === 'refund_requested') {
      appendEvent(db, refund.intent_id, 'refunded', now, refund.amount_minor, meta);
      ledgerEntry(db, refund.intent_id, 'debit', refund.amount_minor, 'refund', now);
    } else if (news.state === 'failed' && stage === 'refund_requested') {
      appendEvent(db, refund.intent_id, 'refund_failed', now, refund.amount_minor, meta);
    } else if (news.state === 'failed' && stage === 'refunded') {
      appendEvent(db, refund.intent_id, 'refund_returned', now, refund.amount_minor, meta);
      ledgerEntry(db, refund.intent_id, 'credit', refund.amount_minor, 'refund returned', now);
    }
  })();
}

const requestOf = (row: IntentRow, refund: RefundRow): RefundRequest => ({
  public_id: row.public_id,
  payment_ref: row.provider_payment_ref,
  refund_id: refund.id,
  amount_minor: refund.amount_minor,
});

/**
 * Refund (full or partial) a succeeded intent.
 *
 * The refundable balance is claimed BEFORE the provider call, in one
 * synchronous step. Checking the balance and only then awaiting the PSP would
 * leave a window in which a second concurrent refund reads the same balance
 * and passes the same check — two requests for the full amount would then both
 * be accepted and the intent would be refunded twice over.
 *
 * The claim is given back only when the provider clearly REFUSED. Without an
 * answer the money may have moved: the refund stays pending, its amount spoken
 * for, and `syncRefund` asks until it is known. Returns false in that case.
 */
export async function refundIntent(
  db: Database.Database,
  provider: PaymentProvider,
  row: IntentRow,
  amountMinor: number | undefined,
  now = Date.now(),
  idempotencyKey: string | null = null,
): Promise<boolean> {
  if (idempotencyKey !== null) {
    const seen = db.prepare('SELECT * FROM refunds WHERE idempotency_key = ? ORDER BY id DESC LIMIT 1').get(idempotencyKey) as RefundRow | undefined;
    const stage = seen ? refundStage(db, seen.id) : null;
    // A refund that was refused never happened: its key may try again.
    if (seen && stage !== 'refund_failed' && stage !== 'refund_returned') {
      // A replay of the same refund is a no-op; the same key for a different
      // refund is a caller bug worth reporting rather than guessing at.
      if (seen.intent_id !== row.id || (amountMinor !== undefined && seen.amount_minor !== amountMinor)) {
        throw new DomainError(409, 'Idempotency key already used for a different refund');
      }
      return stage !== 'refund_requested';
    }
  }

  const refund = claimRefund(db, row, amountMinor, idempotencyKey, now);
  const key = inFlight(db, refund.id);
  refunding.add(key);
  try {
    const answer = await provider.refund(requestOf(row, refund));
    applyRefund(db, refund.id, answer, now);
    if (answer.state === 'failed') throw new DomainError(502, `The payment provider refused the refund: ${answer.reason ?? 'no reason given'}`);
    return answer.state === 'succeeded';
  } catch (err) {
    if (err instanceof ProviderRejected) {
      applyRefund(db, refund.id, { state: 'failed', reason: err.message }, now);
      throw new DomainError(502, `The payment provider refused the refund: ${err.message}`);
    }
    if (err instanceof DomainError) throw err;
    console.warn(`[ps-08] ${row.public_id}: refund ${refund.id} was not answered, asking again later:`, (err as Error).message);
    return false;
  } finally {
    refunding.delete(key);
  }
}

/**
 * Find out what became of a refund whose answer is outstanding. One the
 * provider never received is asked for again — under the same idempotency key,
 * so a first request still under way cannot become a second refund.
 */
async function syncRefund(db: Database.Database, provider: PaymentProvider, refund: RefundRow, now: number): Promise<void> {
  if (!provider.lookupRefund || refunding.has(inFlight(db, refund.id))) return;
  const row = getIntentRow(db, refund.intent_id);
  const key = inFlight(db, refund.id);
  refunding.add(key);
  try {
    const request = requestOf(row, refund);
    applyRefund(db, refund.id, (await provider.lookupRefund(request, refund.provider_ref)) ?? (await provider.refund(request)), now);
  } catch (err) {
    if (!(err instanceof ProviderRejected)) throw err;
    applyRefund(db, refund.id, { state: 'failed', reason: err.message }, now);
  } finally {
    refunding.delete(key);
  }
}

/** Young ones are asked about on every tick, older ones every quarter of an hour: a debit takes days. */
const due = (createdAt: string, checkedAt: string | null, now: number): boolean =>
  checkedAt === null || now - Date.parse(createdAt) < 3_600_000 || now - Date.parse(checkedAt) >= 15 * 60_000;
const SYNC_LIMIT = 50;

/**
 * Ask a real provider about everything still open. Webhooks are the fast way;
 * this is the one that works for a stack the internet cannot reach, and that
 * heals a lost delivery. One that cannot be asked does not hold up the rest.
 */
export async function syncOpen(db: Database.Database, provider: PaymentProvider, now = Date.now()): Promise<number> {
  if (!provider.lookupPayment) return 0;
  const intents = processingRows(db, provider.name).filter((row) => due(row.created_at, row.checked_at, now));
  const refunds = (
    db
      .prepare(
        `SELECT r.* FROM refunds r JOIN payment_intents pi ON pi.id = r.intent_id
         WHERE pi.provider = ? AND (SELECT type FROM intent_events e WHERE e.intent_id = pi.id AND json_extract(e.meta, '$.refund') = r.id ORDER BY e.id DESC LIMIT 1) = 'refund_requested'
         ORDER BY r.checked_at IS NOT NULL, r.checked_at`,
      )
      .all(provider.name) as RefundRow[]
  ).filter((refund) => due(refund.created_at, refund.checked_at, now));
  // Longest unasked first, so a long list is worked through and not restarted.
  intents.sort((a, b) => (a.checked_at ?? '').localeCompare(b.checked_at ?? ''));
  let asked = 0;
  for (const job of [
    ...intents.slice(0, SYNC_LIMIT).map((row) => () => syncIntent(db, provider, row, now)),
    ...refunds.slice(0, SYNC_LIMIT).map((refund) => () => syncRefund(db, provider, refund, now)),
  ]) {
    try {
      await job();
      asked++;
    } catch (err) {
      console.warn('[ps-08] could not ask the provider:', (err as Error).message);
    }
  }
  return asked;
}

/** Take in one verified Stripe event. False when it is about nothing kept here. */
export function applyStripeNews(db: Database.Database, news: StripeNews, now = Date.now()): boolean {
  if (news.kind === 'payment') return applyPayment(db, news.publicId, news.payment, now);
  return db.transaction(() => {
    const row =
      (news.publicId !== null ? getByPublicId(db, news.publicId) : undefined) ??
      (news.paymentRef !== null
        ? (db.prepare('SELECT * FROM payment_intents WHERE provider_payment_ref = ?').get(news.paymentRef) as IntentRow | undefined)
        : undefined);
    if (!row) return false;
    const known =
      (news.refund.providerRef !== undefined
        ? (db.prepare('SELECT * FROM refunds WHERE provider_ref = ?').get(news.refund.providerRef) as RefundRow | undefined)
        : undefined) ??
      (news.refundId !== null
        ? (db.prepare('SELECT * FROM refunds WHERE id = ? AND intent_id = ?').get(news.refundId, row.id) as RefundRow | undefined)
        : undefined);
    // Made by hand in the Stripe dashboard: the money goes back all the same,
    // so it is taken into the books here.
    const refund = known ?? addRefund(db, row.id, news.amountMinor, null, news.refund.providerRef ?? null, now);
    applyRefund(db, refund.id, news.refund, now);
    return true;
  })();
}

/** Reconcile a settlement signalled by an inbound PSP webhook. */
export function reconcileSucceeded(db: Database.Database, publicId: string, now = Date.now()): boolean {
  const row = getByPublicId(db, publicId);
  if (!row) return false;
  settle(db, row, now);
  return true;
}

export function reconcileFailed(db: Database.Database, publicId: string, now = Date.now()): boolean {
  const row = getByPublicId(db, publicId);
  if (!row) return false;
  const { status } = foldOf(db, row);
  if (status === 'processing' || status === 'requires_payment') appendEvent(db, row.id, 'failed', now);
  return true;
}

/**
 * One page of intents, newest first. Status is folded from events, so the
 * page's events are read in one query and grouped — the whole table plus one
 * event query per intent was what this cost before.
 */
export function listIntents(
  db: Database.Database,
  page: { limit: number; offset: number },
): { intents: PaymentIntent[]; total: number } {
  const rows = db
    .prepare('SELECT * FROM payment_intents ORDER BY id DESC LIMIT ? OFFSET ?')
    .all(page.limit, page.offset) as IntentRow[];
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM payment_intents').get() as { n: number };
  const byIntent = new Map<number, EventRow[]>();
  if (rows.length > 0) {
    const events = db
      .prepare('SELECT * FROM intent_events WHERE intent_id IN (SELECT value FROM json_each(?)) ORDER BY id')
      .all(JSON.stringify(rows.map((r) => r.id))) as EventRow[];
    for (const e of events) {
      const list = byIntent.get(e.intent_id) ?? [];
      list.push(e);
      byIntent.set(e.intent_id, list);
    }
  }
  return { intents: rows.map((r) => mapIntent(db, r, byIntent.get(r.id) ?? [])), total: n };
}

/** One page of the reconciliation ledger, newest first. */
export function listLedger(
  db: Database.Database,
  page: { limit: number; offset: number },
): { ledger: LedgerEntry[]; total: number } {
  const ledger = db
    .prepare('SELECT * FROM ledger_entries ORDER BY id DESC LIMIT ? OFFSET ?')
    .all(page.limit, page.offset) as LedgerEntry[];
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM ledger_entries').get() as { n: number };
  return { ledger, total: n };
}
