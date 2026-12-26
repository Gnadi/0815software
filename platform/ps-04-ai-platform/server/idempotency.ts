import { createHash } from 'node:crypto';
import { DomainError } from './errors.js';

/**
 * An idempotency key answers the same question asked again — by the same
 * caller for the same person. A key alone is not proof of that: a module
 * restored from yesterday's backup counts its runs from yesterday's number and
 * reuses today's keys, and got the stored answers, tool calls and data of
 * somebody else's run.
 */
export function hashOf(request: unknown): string {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

export function assertSameRequest(stored: { caller: string | null; request_hash: string | null }, caller: string | null, hash: string): void {
  // Neither is on a row from before both were kept: such a key is not answered from it.
  if (stored.request_hash !== hash || (stored.caller ?? null) !== caller) {
    throw new DomainError(409, 'This idempotency_key was used for another request');
  }
}
