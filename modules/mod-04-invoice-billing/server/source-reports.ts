import type Database from 'better-sqlite3';
import { OfferFetchError, type PlatformHooks } from './platform.js';

/**
 * Telling MOD-13 and MOD-17 what became of the documents billed here.
 *
 * A delivery note shows "not invoiced" until this module says otherwise, and
 * an offer never learned that it was billed at all. The message used to be
 * one best-effort call after the import: lost once, it stayed lost, and a
 * deleted draft or a cancelled invoice was never reported — the delivery
 * looked billed while no invoice for it existed.
 *
 * So the message is a row, written in the transaction that makes it true,
 * and sent afterwards until the other side has taken it. In order per
 * document: "billed" and "released" must not overtake each other. The other
 * side is idempotent, so a repeat after a lost answer does no harm.
 */

export type ReportSource = 'orders' | 'offers';

export interface SourceReport {
  id: number;
  source: ReportSource;
  number: string;
  action: 'billed' | 'released';
  invoice_id: number;
  actor: string;
  created_at: string;
  sent_at: string | null;
  problem: string | null;
}

/** What the import key of a delivery note starts with (transfer-import.ts). */
const ORDERS_PREFIX = 'mod-17-orders-delivery:';

/** How often undelivered messages are tried again. */
export const REPORT_RETRY_MS = 5 * 60_000;

export function sourceOf(originReference: string): { source: ReportSource; number: string } {
  return originReference.startsWith(ORDERS_PREFIX)
    ? { source: 'orders', number: originReference.slice(ORDERS_PREFIX.length) }
    : { source: 'offers', number: originReference };
}

function add(db: Database.Database, source: ReportSource, number: string, action: 'billed' | 'released', invoiceId: number, actor: string): void {
  db.prepare('INSERT INTO source_reports (source, number, action, invoice_id, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    source,
    number,
    action,
    invoiceId,
    actor,
    new Date().toISOString(),
  );
}

/** Invoice `invoiceId` bills this document. Said once per invoice and document. */
export function reportBilled(db: Database.Database, source: ReportSource, number: string, invoiceId: number, actor: string): void {
  const said = db
    .prepare("SELECT 1 FROM source_reports WHERE source = ? AND number = ? AND invoice_id = ? AND action = 'billed'")
    .get(source, number, invoiceId);
  if (!said) add(db, source, number, 'billed', invoiceId, actor);
}

/** The invoice is gone — its draft deleted, or cancelled: every document it billed is open again. */
export function reportReleased(db: Database.Database, invoiceId: number, actor: string): void {
  const billed = db
    .prepare("SELECT DISTINCT source, number FROM source_reports WHERE invoice_id = ? AND action = 'billed' ORDER BY id")
    .all(invoiceId) as { source: ReportSource; number: string }[];
  for (const { source, number } of billed) add(db, source, number, 'released', invoiceId, actor);
}

const running = new WeakMap<Database.Database, Promise<void>>();

async function send(db: Database.Database, platform: PlatformHooks): Promise<void> {
  const open = db.prepare('SELECT * FROM source_reports WHERE sent_at IS NULL AND problem IS NULL ORDER BY id').all() as SourceReport[];
  const held = new Set<string>();
  for (const report of open) {
    const key = `${report.source}:${report.number}`;
    if (held.has(key)) continue;
    const tell = report.source === 'orders' ? platform.tellOrders : platform.tellOffers;
    // Not wired (any more): the row waits, it costs nothing.
    if (!tell) continue;
    try {
      await tell({ number: report.number, action: report.action, invoiceId: report.invoice_id, actor: report.actor });
      db.prepare('UPDATE source_reports SET sent_at = ? WHERE id = ?').run(new Date().toISOString(), report.id);
    } catch (err) {
      held.add(key);
      const message = err instanceof Error ? err.message : String(err);
      // The other side does not know the document: asking every five minutes will not change that.
      if (err instanceof OfferFetchError && err.status === 404) db.prepare('UPDATE source_reports SET problem = ? WHERE id = ?').run(message, report.id);
      console.warn(`[mod-04] telling ${report.source} that ${report.number} was ${report.action} failed:`, message);
    }
  }
}

/** Send what is waiting. Never throws; one run at a time, so the order holds. */
export function sendSourceReports(db: Database.Database, platform: PlatformHooks): Promise<void> {
  const next = (running.get(db) ?? Promise.resolve()).then(() => send(db, platform)).catch((err) => console.warn('[mod-04] source reports failed:', err));
  running.set(db, next);
  return next;
}

export function startSourceReports(db: Database.Database, platform: PlatformHooks, intervalMs = REPORT_RETRY_MS): () => void {
  void sendSourceReports(db, platform);
  const timer = setInterval(() => void sendSourceReports(db, platform), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
