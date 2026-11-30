import { AuditClient, PaymentsClient, type PaymentIntent } from '@0815software/platform-clients';

/**
 * Optional integration with PS-07 Audit Log (AUDIT_URL: staff writes go on the
 * trail) and PS-08 Payments. When `PAYMENTS_URL` is configured,
 * checkout collects payment for the order total; otherwise the module keeps its
 * standalone behaviour (orders are placed unpaid, marked paid by an admin), so
 * mod-07 still runs perfectly on its own. The hook is best-effort — a payments
 * outage must never fail a placed order.
 */

export interface PlatformConfig {
  /** PS-03 — read by server/people.ts for notifications to people. */
  notificationUrl?: string;
  paymentsUrl?: string;
  /** PS-07 — staff writes go on the tamper-evident trail when set. */
  auditUrl?: string;
  serviceToken?: string;
}

export interface AuditInfo {
  actor: string;
  action: string;
  resource: string;
  before?: unknown;
  after?: unknown;
  metadata?: Record<string, unknown>;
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
  /** Record a staff write on PS-07. Best-effort: never throws. */
  audit(info: AuditInfo): Promise<void>;
}

export const noopPlatform: PlatformHooks = {
  async payOrder() {
    return null;
  },
  async paymentIntentStatus() {
    return null;
  },
  async audit() {
    /* standalone: nothing to do */
  },
};

function intentResult(intent: PaymentIntent): PaymentResult {
  return { id: intent.id, public_id: intent.public_id, status: intent.status, amount_minor: intent.amount_minor };
}

export function buildPlatform(cfg: PlatformConfig): PlatformHooks {
  const payments = cfg.paymentsUrl ? new PaymentsClient({ baseUrl: cfg.paymentsUrl, serviceToken: cfg.serviceToken }) : null;
  const auditor = cfg.auditUrl ? new AuditClient({ baseUrl: cfg.auditUrl, serviceToken: cfg.serviceToken }) : null;
  if (!payments && !auditor) return noopPlatform;

  return {
    async audit(info: AuditInfo): Promise<void> {
      if (!auditor) return;
      // Best-effort: an audit outage never fails the write it describes.
      try {
        await auditor.record(info);
      } catch (err) {
        console.warn('[mod-07] audit failed:', err);
      }
    },

    async payOrder(info: PayOrderInfo): Promise<PaymentResult> {
      if (!payments) return null;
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
      if (!payments) return null;
      return intentResult(await payments.getIntent(intentId));
    },
  };
}
