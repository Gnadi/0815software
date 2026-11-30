import { PaymentsClient, type PaymentIntent } from '@0815software/platform-clients';

/**
 * Optional integration with PS-08 Payments. When `PAYMENTS_URL` is configured,
 * checkout collects payment for the order total; otherwise the module keeps its
 * standalone behaviour (orders are placed unpaid, marked paid by an admin), so
 * mod-07 still runs perfectly on its own. The hook is best-effort — a payments
 * outage must never fail a placed order.
 */

export interface PlatformConfig {
  /** PS-03 — read by server/people.ts for notifications to people. */
  notificationUrl?: string;
  paymentsUrl?: string;
  serviceToken?: string;
}

export interface PayOrderInfo {
  ref: string;
  amountMinor: number;
  currency: string;
}

/** A PS-08 intent as this module needs it, or null when Payments is not configured. */
export type PaymentResult = { id: number; public_id: string; status: string; amount_minor: number } | null;

export interface PlatformHooks {
  payOrder(info: PayOrderInfo): Promise<PaymentResult>;
  /** Re-read an intent — how a payment that settles after checkout is followed up. */
  paymentIntentStatus(intentId: number): Promise<PaymentResult>;
}

export const noopPlatform: PlatformHooks = {
  async payOrder() {
    return null;
  },
  async paymentIntentStatus() {
    return null;
  },
};

function intentResult(intent: PaymentIntent): PaymentResult {
  return { id: intent.id, public_id: intent.public_id, status: intent.status, amount_minor: intent.amount_minor };
}

export function buildPlatform(cfg: PlatformConfig): PlatformHooks {
  const payments = cfg.paymentsUrl ? new PaymentsClient({ baseUrl: cfg.paymentsUrl, serviceToken: cfg.serviceToken }) : null;
  if (!payments) return noopPlatform;

  return {
    async payOrder(info: PayOrderInfo): Promise<PaymentResult> {
      // Idempotent on the order ref AND its amount, so a retried checkout
      // never double-charges and a key can never mean two different sums.
      const intent = await payments.createIntent({
        reference: `order:${info.ref}`,
        amount_minor: info.amountMinor,
        currency: info.currency,
        confirm: true,
        idempotency_key: `order:${info.ref}:${info.amountMinor}`,
      });
      return intentResult(intent);
    },

    async paymentIntentStatus(intentId: number): Promise<PaymentResult> {
      return intentResult(await payments.getIntent(intentId));
    },
  };
}
