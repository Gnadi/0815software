import { BaseClient } from './http.js';
import type { CreateIntentInput, LedgerEntry, PageInfo, PageQuery, PaymentIntent } from './types.js';

/** Client for PS-08 Payments (default port 4008). */
export class PaymentsClient extends BaseClient {
  /** Create a payment intent; idempotent on `idempotency_key`. */
  createIntent(input: CreateIntentInput): Promise<PaymentIntent> {
    return this.apiPost<PaymentIntent>('/api/intents', input);
  }

  getIntent(id: number): Promise<PaymentIntent> {
    return this.apiGet(`/api/intents/${encodeURIComponent(String(id))}`);
  }

  /** Start the payment. With a real provider the answer carries `checkout_url`: the page to send the customer to. */
  confirm(id: number, urls: { return_url?: string; cancel_url?: string } = {}): Promise<PaymentIntent> {
    return this.apiPost<PaymentIntent>(`/api/intents/${encodeURIComponent(String(id))}/confirm`, urls);
  }

  /** Call off a payment nobody has made yet; 409 when the customer was quicker. */
  cancel(id: number): Promise<PaymentIntent> {
    return this.apiPost<PaymentIntent>(`/api/intents/${encodeURIComponent(String(id))}/cancel`, {});
  }

  /**
   * Refund the full amount, or a partial `amountMinor`. Pass an
   * `idempotencyKey` when the caller may retry: a request that timed out
   * leaves you unable to tell whether the money moved, and replaying the same
   * key is then a no-op instead of a second refund.
   * `amount_refund_pending_minor` > 0 in the answer: asked for, not known yet.
   */
  refund(id: number, amountMinor?: number, idempotencyKey?: string): Promise<PaymentIntent> {
    const body: Record<string, unknown> = {};
    if (amountMinor !== undefined) body.amount_minor = amountMinor;
    if (idempotencyKey !== undefined) body.idempotency_key = idempotencyKey;
    return this.apiPost<PaymentIntent>(`/api/intents/${encodeURIComponent(String(id))}/refund`, body);
  }

  /** One page of intents, newest first, status folded. */
  listIntents(page: PageQuery = {}): Promise<{ intents: PaymentIntent[] } & PageInfo> {
    return this.apiGet(`/api/intents${pageSuffix(page)}`);
  }

  /** One page of the reconciliation ledger, newest first. */
  ledger(page: PageQuery = {}): Promise<{ ledger: LedgerEntry[] } & PageInfo> {
    return this.apiGet(`/api/ledger${pageSuffix(page)}`);
  }
}

function pageSuffix(page: PageQuery): string {
  const qs = new URLSearchParams();
  if (page.limit !== undefined) qs.set('limit', String(page.limit));
  if (page.offset !== undefined) qs.set('offset', String(page.offset));
  return qs.toString() ? `?${qs.toString()}` : '';
}
