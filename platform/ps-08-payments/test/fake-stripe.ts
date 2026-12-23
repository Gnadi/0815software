import { readFileSync } from 'node:fs';
import type { FetchLike } from '../server/providers/index.js';

/**
 * A Stripe that keeps sessions and refunds in memory and is as strict as the
 * real one about what it is sent: every request body is held against an extract
 * of Stripe's published OpenAPI document, so a made-up field name (`metadata`
 * as one string, `payment_method_types` on a session) fails here and not on a
 * customer's first order.
 */
type Spec = string | { enum: string[] } | { list: Spec } | { map: 'string' } | { fields: Record<string, Spec>; required?: string[] };
export const OPENAPI = JSON.parse(readFileSync(new URL('./fixtures/stripe-openapi-extract.json', import.meta.url), 'utf8')) as {
  version: string;
  requests: Record<string, Spec>;
  enums: Record<string, string[]>;
  events: string[];
};

function check(spec: Spec, path: string[], value: string, whole: string): void {
  const [head, ...rest] = path;
  if (typeof spec === 'string') {
    if (head !== undefined) throw new Error(`${whole}: nothing below a ${spec}`);
    if (spec === 'integer' && !/^\d+$/.test(value)) throw new Error(`${whole}: "${value}" is not an integer`);
    if (spec === 'boolean' && value !== 'true' && value !== 'false') throw new Error(`${whole}: "${value}" is not a boolean`);
    return;
  }
  if ('enum' in spec) {
    if (head !== undefined || !spec.enum.includes(value)) throw new Error(`${whole}: "${value}" is not one of ${spec.enum.join(', ')}`);
    return;
  }
  if (head === undefined) throw new Error(`${whole}: needs [keys]`);
  if ('map' in spec) {
    if (rest.length > 0) throw new Error(`${whole}: too deep`);
    return;
  }
  if ('list' in spec) return check(spec.list, rest, value, whole);
  const next = Object.hasOwn(spec.fields, head) ? spec.fields[head] : undefined;
  if (next === undefined) throw new Error(`${whole}: unknown parameter`);
  check(next, rest, value, whole);
}

export interface Session {
  id: string;
  status: string;
  payment_status: string;
  payment_intent: string | null;
  payment_intent_status: string;
  url: string | null;
  amount_total: number;
  currency: string;
  expires_at: number;
  metadata: Record<string, string>;
}
export interface Refund {
  id: string;
  status: string;
  amount: number;
  payment_intent: string;
  metadata: Record<string, string>;
  failure_reason?: string;
}

export class FakeStripe {
  sessions = new Map<string, Session>();
  refunds = new Map<string, Refund>();
  calls: { method: string; path: string; key: string | undefined; params: Record<string, string> }[] = [];
  private answers = new Map<string, { status: number; body: unknown }>();
  /** Fail the next call: `before` it is carried out, or `after`, when only the answer is lost. */
  next: { when: 'before' | 'after'; how: 'network' | number; message?: string } | null = null;
  refundStatus = 'succeeded';
  private n = 0;

  constructor(private clock: () => number) {}

  fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const params = Object.fromEntries(init.method === 'POST' ? new URLSearchParams(init.body ?? '') : u.searchParams);
    const key = init.headers['idempotency-key'];
    this.calls.push({ method: init.method, path: u.pathname, key, params });
    if (init.headers.authorization !== 'Bearer sk_test') return this.answer(401, { error: { type: 'invalid_request_error', message: 'Invalid API Key provided' } });
    if (init.headers['stripe-version'] !== OPENAPI.version) throw new Error('unpinned Stripe-Version');
    const fail = this.next;
    this.next = null;
    const broken = () => {
      if (fail!.how === 'network') throw new TypeError('fetch failed');
      return this.answer(fail!.how as number, { error: { message: fail!.message ?? 'boom' } });
    };
    if (fail?.when === 'before') return broken();
    const replay = key !== undefined ? this.answers.get(key) : undefined;
    const { status, body } = replay ?? this.handle(init.method, u.pathname, params);
    if (key !== undefined && status < 400) this.answers.set(key, { status, body });
    if (fail?.when === 'after') return broken();
    return this.answer(status, body);
  };

  private answer(status: number, body: unknown) {
    return { ok: status < 400, status, json: async () => structuredClone(body) };
  }

  private handle(method: string, path: string, params: Record<string, string>): { status: number; body: unknown } {
    const bad = (message: string, status = 400) => ({ status, body: { error: { type: 'invalid_request_error', message } } });
    const spec = OPENAPI.requests[path];
    if (method === 'POST' && spec) {
      for (const [name, value] of Object.entries(params)) check(spec, name.replaceAll(']', '').split('['), value, name);
    }
    if (method === 'POST' && path === '/v1/checkout/sessions') {
      if (!params.success_url || !params['line_items[0][price_data][product_data][name]']) return bad('missing parameter');
      const id = `cs_test_${++this.n}`;
      const session: Session = {
        id,
        status: 'open',
        payment_status: 'unpaid',
        payment_intent: null,
        payment_intent_status: 'requires_payment_method',
        url: `https://checkout.stripe.com/c/pay/${id}`,
        amount_total: Number(params['line_items[0][price_data][unit_amount]']) * Number(params['line_items[0][quantity]']),
        currency: params['line_items[0][price_data][currency]']!,
        expires_at: Math.floor(this.clock() / 1000) + 86_400,
        metadata: { ref: params['metadata[ref]']! },
      };
      this.sessions.set(id, session);
      return { status: 200, body: session };
    }
    const session = /^\/v1\/checkout\/sessions\/([^/]+)(\/expire)?$/.exec(path);
    if (session) {
      const s = this.sessions.get(session[1]!);
      if (!s) return bad('No such session', 404);
      if (session[2]) {
        if (s.status !== 'open') return bad('Only Checkout Sessions with a status in ["open"] can be expired.');
        this.expire(s.id);
      }
      const { payment_intent_status, ...plain } = s;
      return { status: 200, body: { ...plain, payment_intent: params['expand[]'] && s.payment_intent ? { id: s.payment_intent, status: payment_intent_status } : s.payment_intent } };
    }
    if (method === 'POST' && path === '/v1/refunds') {
      const paid = [...this.sessions.values()].find((s) => s.payment_intent === params.payment_intent && s.payment_status === 'paid');
      if (!paid) return bad('No such payment_intent', 404);
      const refund = this.addRefund(params.payment_intent!, Number(params.amount), { ref: params['metadata[ref]']!, refund: params['metadata[refund]']! });
      return { status: 200, body: refund };
    }
    if (method === 'GET' && path === '/v1/refunds') return { status: 200, body: { data: [...this.refunds.values()].filter((r) => r.payment_intent === params.payment_intent) } };
    const refund = this.refunds.get(path.replace('/v1/refunds/', ''));
    return refund ? { status: 200, body: refund } : bad(`Unrecognized request URL (${method}: ${path})`, 404);
  }

  addRefund(paymentIntent: string, amount: number, metadata: Record<string, string> = {}): Refund {
    const refund: Refund = { id: `re_${++this.n}`, status: this.refundStatus, amount, payment_intent: paymentIntent, metadata };
    this.refunds.set(refund.id, refund);
    return refund;
  }

  // ── What the customer does on Stripe's page ──
  /** `debit`: the customer is done, the money comes in days. */
  pay(id: string, how: 'card' | 'debit' = 'card'): Session {
    const s = this.sessions.get(id)!;
    Object.assign(s, {
      status: 'complete',
      url: null,
      payment_intent: `pi_stripe_${++this.n}`,
      payment_status: how === 'card' ? 'paid' : 'unpaid',
      payment_intent_status: how === 'card' ? 'succeeded' : 'processing',
    });
    return s;
  }
  expire(id: string): Session {
    return Object.assign(this.sessions.get(id)!, { status: 'expired', url: null });
  }
}
