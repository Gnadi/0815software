import type { PaymentProvider, PaymentState, RefundState } from './index.js';

/**
 * The default provider: fully deterministic and offline. Confirming an intent
 * puts it in `processing` (it settles to `succeeded` on the next
 * `POST /api/tick`, mirroring a real PSP's asynchronous settlement); refunds
 * settle immediately. Zero external calls, reproducible in CI. No money moves.
 */
export const mockProvider: PaymentProvider = {
  name: 'mock',
  async confirm(): Promise<PaymentState> {
    return { state: 'awaiting' };
  },
  async refund(): Promise<RefundState> {
    return { state: 'succeeded' };
  },
};
