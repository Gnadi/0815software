import { AuditClient, NotificationClient, PaymentsClient, type PaymentIntent } from '@0815software/platform-clients';

/**
 * Optional integration with PS-07 Audit Log (AUDIT_URL: staff writes go on the
 * trail) and PS-08 Payments. When `PAYMENTS_URL` is configured,
 * customers may pay the order total online; otherwise the module keeps its
 * standalone behaviour (orders are placed unpaid, marked paid by an admin), so
 * mod-07 still runs perfectly on its own. A payments outage never fails a
 * placed order (server/online-payments.ts decides what does).
 */

export interface PlatformConfig {
  /** PS-03 — mails to customers here, notifications to staff in server/people.ts. */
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

export interface CustomerMail {
  to: string;
  subject: string;
  body: string;
  idempotencyKey: string;
}

export interface PayOrderInfo {
  ref: string;
  amountMinor: number;
  currency: string;
  /** Names the order, the amount and the attempt: a repeat converges on one intent. */
  idempotencyKey: string;
}

/** A PS-08 intent as this module needs it, or null when Payments is not configured. */
export type PaymentResult = {
  id: number;
  public_id: string;
  status: string;
  amount_minor: number;
  amount_refunded_minor?: number;
  /** Asked back, outcome not known yet. */
  amount_refund_pending_minor?: number;
  /** The page the customer pays on, while there is one. */
  checkout_url?: string | null;
} | null;

export interface PlatformHooks {
  /** Whether customers can pay online here at all. */
  onlinePayments: boolean;
  /** Create an intent WITHOUT starting it, so it is on record here before anything can be charged. */
  createPayment(info: PayOrderInfo): Promise<PaymentResult>;
  /** Start it; the customer comes back to `returnUrl`. */
  confirmPayment(intentId: number, returnUrl: string): Promise<PaymentResult>;
  /** Call off one nobody has paid. Throws when the customer was quicker. */
  cancelPayment(intentId: number): Promise<PaymentResult>;
  /** Give it back: `amountMinor` of it, or all that is left. The same key again is the same refund. */
  refundPayment(intentId: number, idempotencyKey: string, amountMinor?: number): Promise<PaymentResult>;
  /** Re-read an intent — how a payment that settles after checkout is followed up. */
  paymentIntentStatus(intentId: number): Promise<PaymentResult>;
  /** Hand a mail to PS-03, which delivers and retries it; throws when it did not take it. Absent without PS-03. */
  sendMail?(mail: CustomerMail): Promise<void>;
  /** Record a staff write on PS-07. Best-effort: never throws. */
  audit(info: AuditInfo): Promise<void>;
}

export const noopPlatform: PlatformHooks = {
  onlinePayments: false,
  async createPayment() {
    return null;
  },
  async confirmPayment() {
    return null;
  },
  async cancelPayment() {
    return null;
  },
  async refundPayment() {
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
  return {
    id: intent.id,
    public_id: intent.public_id,
    status: intent.status,
    amount_minor: intent.amount_minor,
    amount_refunded_minor: intent.amount_refunded_minor,
    amount_refund_pending_minor: intent.amount_refund_pending_minor,
    checkout_url: intent.checkout_url ?? null,
  };
}

export function buildPlatform(cfg: PlatformConfig): PlatformHooks {
  const payments = cfg.paymentsUrl ? new PaymentsClient({ baseUrl: cfg.paymentsUrl, serviceToken: cfg.serviceToken }) : null;
  const auditor = cfg.auditUrl ? new AuditClient({ baseUrl: cfg.auditUrl, serviceToken: cfg.serviceToken }) : null;
  const notify = cfg.notificationUrl ? new NotificationClient({ baseUrl: cfg.notificationUrl, serviceToken: cfg.serviceToken }) : null;
  if (!payments && !auditor && !notify) return noopPlatform;

  return {
    onlinePayments: payments !== null,

    ...(notify
      ? {
          async sendMail(mail: CustomerMail): Promise<void> {
            await notify.send({ channel: 'transactional-email', to: mail.to, subject: mail.subject, body: mail.body, idempotency_key: mail.idempotencyKey });
          },
        }
      : {}),

    async audit(info: AuditInfo): Promise<void> {
      if (!auditor) return;
      // Best-effort: an audit outage never fails the write it describes.
      try {
        await auditor.record(info);
      } catch (err) {
        console.warn('[mod-07] audit failed:', err);
      }
    },

    async createPayment(info: PayOrderInfo): Promise<PaymentResult> {
      if (!payments) return null;
      return intentResult(
        await payments.createIntent({
          reference: `order:${info.ref}`,
          description: info.ref,
          amount_minor: info.amountMinor,
          currency: info.currency,
          idempotency_key: info.idempotencyKey,
        }),
      );
    },

    async confirmPayment(intentId: number, returnUrl: string): Promise<PaymentResult> {
      if (!payments) return null;
      return intentResult(await payments.confirm(intentId, { return_url: returnUrl }));
    },

    async cancelPayment(intentId: number): Promise<PaymentResult> {
      if (!payments) return null;
      return intentResult(await payments.cancel(intentId));
    },

    async refundPayment(intentId: number, idempotencyKey: string, amountMinor?: number): Promise<PaymentResult> {
      if (!payments) return null;
      return intentResult(await payments.refund(intentId, amountMinor, idempotencyKey));
    },

    async paymentIntentStatus(intentId: number): Promise<PaymentResult> {
      if (!payments) return null;
      return intentResult(await payments.getIntent(intentId));
    },
  };
}
