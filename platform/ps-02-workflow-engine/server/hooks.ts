import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';

/**
 * Inbound hook secrets: one per `webhook` trigger.
 *
 * The secret is the whole credential — it is the last segment of the URL a
 * third party (a form, a payment provider, a CI job) is given — so each
 * trigger gets its own, and it opens that trigger and nothing else. It used
 * to be the stack's machine token, so whoever was handed one hook URL could
 * fire every webhook and event trigger and call every service in the stack.
 *
 * Only the SHA-256 digest is stored. The plaintext is shown once, when the
 * trigger is created or its secret rotated; a database dump or a backup
 * reveals no working hook URL.
 */

/** A fresh hook secret: 256 bits, URL-safe, prefixed so a leak is recognisable. */
export function newHookSecret(): string {
  return `whk_${randomBytes(32).toString('base64url')}`;
}

export function hookDigest(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export interface HookTriggerRow {
  id: number;
  workflow_key: string;
  enabled: number;
  hook_secret_hash: string;
}

/**
 * The webhook trigger a presented secret belongs to, or null.
 *
 * Every candidate is compared with timingSafeEqual and the loop never exits
 * early, so the response time says nothing about how much of a guess matched
 * or which trigger it came close to. Digests are fixed-length, so the
 * comparison never throws on a short guess.
 */
export function findHookTrigger(db: Database.Database, presented: string): HookTriggerRow | null {
  const digest = Buffer.from(hookDigest(presented), 'hex');
  const rows = db
    .prepare(
      "SELECT id, workflow_key, enabled, hook_secret_hash FROM triggers WHERE type = 'webhook' AND hook_secret_hash IS NOT NULL",
    )
    .all() as HookTriggerRow[];
  let found: HookTriggerRow | null = null;
  for (const row of rows) {
    const stored = Buffer.from(row.hook_secret_hash, 'hex');
    if (stored.length === digest.length && timingSafeEqual(stored, digest) && found === null) found = row;
  }
  return found;
}
