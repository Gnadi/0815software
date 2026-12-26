import {
  ProviderRejected,
  type FetchLike,
  type PaymentProvider,
  type PaymentState,
  type RefundRequest,
  type RefundState,
} from './index.js';

/**
 * Stripe, over plain form-encoded `fetch` calls — no SDK.
 *
 * A payment is a hosted **Checkout Session**: PS-08 creates it, the customer
 * enters their card (or picks whatever else is switched on in the Stripe
 * dashboard) on Stripe's own page, and comes back to `success_url`. No card
 * data touches this stack, and 3-D Secure is Stripe's job. Creating a
 * PaymentIntent with `confirm=true` cannot work from here: there is no payment
 * method to confirm it with.
 *
 * What was paid arrives twice, and either alone is enough: as a webhook
 * (`readStripeEvent`), and by asking (`lookupPayment`) — a stack that cannot
 * be reached from the internet never sees a webhook.
 *
 * Fields, enums and event names are from Stripe's published OpenAPI document
 * for the version pinned below (github.com/stripe/openapi).
 */
const API = 'https://api.stripe.com';
/** Pinned: otherwise the shape of every answer follows a switch in somebody's dashboard. */
export const STRIPE_VERSION = '2026-09-30.endive';

type Json = Record<string, unknown>;

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value: unknown): Json => (typeof value === 'object' && value !== null ? (value as Json) : {});
/** An expandable field holds the id, or the object it names. */
const idOf = (value: unknown): string | null => text(value) ?? text(obj(value).id);

/** 409 is a parallel request on the same key, 429 a queue: both say nothing about the outcome. */
const isRefusal = (status: number): boolean => status >= 400 && status < 500 && status !== 409 && status !== 429;

function sessionState(session: Json): PaymentState {
  const base: PaymentState = {
    state: 'open',
    providerRef: text(session.id) ?? undefined,
    paymentRef: idOf(session.payment_intent),
    amountMinor: num(session.amount_total),
    currency: text(session.currency),
    checkoutUrl: text(session.url),
    checkoutExpiresAt: num(session.expires_at) === null ? null : new Date(num(session.expires_at)! * 1000).toISOString(),
  };
  if (session.payment_status === 'paid' || session.payment_status === 'no_payment_required') return { ...base, state: 'paid' };
  if (session.status === 'expired') return { ...base, state: 'expired' };
  if (session.status === 'complete') {
    // Done on the customer's side, not paid yet: a direct debit takes days. It
    // failed when the payment is asking for another method again.
    const payment = text(obj(session.payment_intent).status);
    return { ...base, state: payment === 'requires_payment_method' || payment === 'canceled' ? 'failed' : 'awaiting' };
  }
  return base;
}

function refundState(refund: Json): RefundState {
  const providerRef = text(refund.id) ?? undefined;
  if (refund.status === 'succeeded') return { state: 'succeeded', providerRef };
  if (refund.status === 'failed' || refund.status === 'canceled') {
    return { state: 'failed', providerRef, reason: text(refund.failure_reason) ?? String(refund.status) };
  }
  return { state: 'pending', providerRef };
}

/** What one verified Stripe event says about one payment or refund. */
export type StripeNews =
  | { kind: 'payment'; publicId: string; payment: PaymentState }
  | {
      kind: 'refund';
      publicId: string | null;
      paymentRef: string | null;
      /** PS-08's own refund id; null for one made in the Stripe dashboard. */
      refundId: number | null;
      amountMinor: number;
      refund: RefundState;
    };

/** Read a verified event; null for one that says nothing about an intent of ours. */
export function readStripeEvent(event: unknown): StripeNews | null {
  const type = text(obj(event).type);
  const object = obj(obj(obj(event).data).object);
  const metadata = obj(object.metadata);
  const publicId = text(metadata.ref);
  switch (type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
    case 'checkout.session.expired':
      return publicId ? { kind: 'payment', publicId, payment: sessionState(object) } : null;
    case 'checkout.session.async_payment_failed':
      return publicId ? { kind: 'payment', publicId, payment: { ...sessionState(object), state: 'failed' } } : null;
    case 'payment_intent.succeeded':
      return publicId
        ? {
            kind: 'payment',
            publicId,
            payment: { state: 'paid', paymentRef: text(object.id), amountMinor: num(object.amount_received), currency: text(object.currency) },
          }
        : null;
    case 'refund.created':
    case 'refund.updated':
    case 'refund.failed':
    case 'charge.refund.updated': {
      const amountMinor = num(object.amount);
      if (amountMinor === null) return null;
      const refundId = text(metadata.refund);
      return {
        kind: 'refund',
        publicId,
        paymentRef: idOf(object.payment_intent),
        refundId: refundId !== null && /^\d+$/.test(refundId) ? Number(refundId) : null,
        amountMinor,
        refund: refundState(object),
      };
    }
    default:
      return null;
  }
}

export function stripeProvider(secretKey: string, fetchImpl: FetchLike): PaymentProvider {
  const call = async (method: 'GET' | 'POST', path: string, params: Record<string, string> = {}, idempotencyKey?: string): Promise<Json> => {
    const encoded = new URLSearchParams(params).toString();
    const headers: Record<string, string> = { authorization: `Bearer ${secretKey}`, 'stripe-version': STRIPE_VERSION };
    if (method === 'POST') headers['content-type'] = 'application/x-www-form-urlencoded';
    if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey;
    const res = await fetchImpl(`${API}${path}${method === 'GET' && encoded !== '' ? `?${encoded}` : ''}`, {
      method,
      headers,
      ...(method === 'POST' ? { body: encoded } : {}),
    });
    const answer = obj(await res.json().catch(() => null));
    if (res.ok) return answer;
    const said = text(obj(answer.error).message);
    const message = `Stripe HTTP ${res.status}${said ? `: ${said}` : ''}`;
    throw isRefusal(res.status) ? new ProviderRejected(message) : new Error(message);
  };
  const refundPath = (id: string) => `/v1/refunds/${encodeURIComponent(id)}`;
  const sessionPath = (id: string) => `/v1/checkout/sessions/${encodeURIComponent(id)}`;

  return {
    name: 'stripe',

    async confirm(req): Promise<PaymentState> {
      if (req.returnUrl === null) throw new ProviderRejected('a return_url is needed: where the customer comes back to after paying');
      const what = req.description ?? req.reference;
      const session = await call(
        'POST',
        '/v1/checkout/sessions',
        {
          mode: 'payment',
          success_url: req.returnUrl,
          cancel_url: req.cancelUrl ?? req.returnUrl,
          'line_items[0][quantity]': '1',
          'line_items[0][price_data][currency]': req.currency.toLowerCase(),
          'line_items[0][price_data][unit_amount]': String(req.amount_minor),
          'line_items[0][price_data][product_data][name]': what,
          client_reference_id: req.public_id,
          // On both objects: session events carry the first, payment events the second.
          'metadata[ref]': req.public_id,
          'payment_intent_data[metadata][ref]': req.public_id,
          'payment_intent_data[description]': what,
          // The amount on the invoice is the amount paid, in its currency.
          'adaptive_pricing[enabled]': 'false',
        },
        `ps08:${req.public_id}:confirm:${req.attempt}`,
      );
      if (text(session.id) === null) throw new Error('Stripe answered without a session id');
      return sessionState(session);
    },

    async lookupPayment(providerRef): Promise<PaymentState> {
      return sessionState(await call('GET', sessionPath(providerRef), { 'expand[]': 'payment_intent' }));
    },

    async cancel(providerRef): Promise<void> {
      await call('POST', `${sessionPath(providerRef)}/expire`);
    },

    async refund(req: RefundRequest): Promise<RefundState> {
      if (req.payment_ref === null) throw new ProviderRejected('Stripe has no payment on record for this intent');
      const refund = await call(
        'POST',
        '/v1/refunds',
        {
          payment_intent: req.payment_ref,
          amount: String(req.amount_minor),
          'metadata[ref]': req.public_id,
          'metadata[refund]': String(req.refund_id),
        },
        `ps08:${req.public_id}:refund:${req.refund_id}`,
      );
      if (text(refund.id) === null) throw new Error('Stripe answered without a refund id');
      return refundState(refund);
    },

    async lookupRefund(req, providerRef): Promise<RefundState | null> {
      if (providerRef !== null) return refundState(await call('GET', refundPath(providerRef)));
      if (req.payment_ref === null) return null;
      const list = await call('GET', '/v1/refunds', { payment_intent: req.payment_ref, limit: '100' });
      const mine = (Array.isArray(list.data) ? list.data : [])
        .map(obj)
        .find((r) => obj(r.metadata).ref === req.public_id && obj(r.metadata).refund === String(req.refund_id));
      return mine ? refundState(mine) : null;
    },
  };
}
