/** Injectable HTTP client (returns status + JSON body) so tests stay offline. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/** A provider that never answers must not hold a payment request open forever. */
const PROVIDER_TIMEOUT_MS = 30_000;

export const defaultFetch: FetchLike = async (url, init) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
  return { ok: res.ok, status: res.status, json: () => res.json() };
};

/**
 * The provider read the request and said no: nothing happened, and nothing
 * will. Any OTHER error from a provider call (a timeout, a dropped connection,
 * a 5xx) means the outcome is not known — the request may well have been
 * carried out — and must never be booked as "no money moved".
 */
export class ProviderRejected extends Error {}

/** Where a started payment stands at the provider. */
export interface PaymentState {
  /**
   * `open` — the customer has not paid yet (there may be a page to pay on);
   * `awaiting` — the customer is done, the money is still on its way (a direct
   * debit); `expired` — the page ran out unpaid, a new one may be opened.
   */
  state: 'open' | 'awaiting' | 'paid' | 'failed' | 'expired';
  /** The provider's id of what was started (Stripe: the Checkout Session). */
  providerRef?: string;
  /** The provider's id of the payment itself — what a refund names. */
  paymentRef?: string | null;
  /** What was paid, to be held against what was asked for. */
  amountMinor?: number | null;
  currency?: string | null;
  /** The page the customer pays on, while there is one. */
  checkoutUrl?: string | null;
  checkoutExpiresAt?: string | null;
}

export interface RefundState {
  state: 'succeeded' | 'pending' | 'failed';
  providerRef?: string;
  reason?: string;
}

export interface ConfirmRequest {
  public_id: string;
  reference: string;
  description: string | null;
  amount_minor: number;
  currency: string;
  /** Counts up with every start, so a second page is not the first one replayed. */
  attempt: number;
  returnUrl: string | null;
  cancelUrl: string | null;
}

export interface RefundRequest {
  public_id: string;
  payment_ref: string | null;
  refund_id: number;
  amount_minor: number;
}

/**
 * A payment provider. `confirm` STARTS a payment; it must be safe to give up on
 * without an answer, i.e. nothing can be charged on a start whose answer never
 * arrived (Stripe: nobody has the address of that page).
 */
export interface PaymentProvider {
  name: string;
  confirm(req: ConfirmRequest): Promise<PaymentState>;
  /** Must carry its own idempotency, so asking twice for one refund_id is one refund. */
  refund(req: RefundRequest): Promise<RefundState>;
  /** Where a started payment stands now. Absent = the provider has nothing to ask (mock). */
  lookupPayment?(providerRef: string): Promise<PaymentState>;
  /** A refund by its provider id, or — when its answer was lost — by what it was asked as. Null: never arrived. */
  lookupRefund?(req: RefundRequest, providerRef: string | null): Promise<RefundState | null>;
  /** Withdraw a payment nobody has made yet; throws ProviderRejected when it is too late. */
  cancel?(providerRef: string): Promise<void>;
}
