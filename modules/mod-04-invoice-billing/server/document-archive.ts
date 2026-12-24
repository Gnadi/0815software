import type Database from 'better-sqlite3';
import type { SellerConfig } from './config.js';
import { storeDocument, type EInvoiceDocument } from './einvoice-data.js';
import { DomainError, getCustomer, getInvoice, nowIso } from './invoices.js';
import type { PlatformHooks } from './platform.js';

/**
 * The second copy of every issued document, in PS-06.
 *
 * It used to be one best-effort call at issue. An outage at that moment left
 * the invoice out of the archive for good, and nothing said so — nor that a
 * PS-06 without the bucket had answered 404 to every one of them. So what has
 * to be there is derived from what was issued, what arrived is written down,
 * and the difference is sent again until it is empty: invoices from before the
 * archive was wired included.
 */

/** How often what is missing in the archive is tried again. */
export const ARCHIVE_RETRY_MS = 5 * 60_000;

/** After this many documents in a row were not taken, the archive is down: the rest waits for the next round. */
const GIVE_UP_AFTER = 3;

/** Who stored a document nobody downloaded: no person did. */
const AUTOMATIC = 'automatic';

/** `invoice`, `cancellation` and credit notes that nobody has downloaded yet, so no file of them exists. */
const UNSTORED_SQL = `
  SELECT i.id AS invoice_id, 'invoice' AS document, 0 AS note_id FROM invoices i
   WHERE i.status <> 'draft'
     AND NOT EXISTS (SELECT 1 FROM issued_documents d WHERE d.invoice_id = i.id AND d.document = 'invoice')
  UNION ALL
  SELECT i.id, 'cancellation', 0 FROM invoices i
   WHERE i.status = 'cancelled'
     AND NOT EXISTS (SELECT 1 FROM issued_documents d WHERE d.invoice_id = i.id AND d.document = 'cancellation')
  UNION ALL
  SELECT n.invoice_id, 'credit_note', n.id FROM credit_notes n
   WHERE NOT EXISTS (SELECT 1 FROM issued_documents d WHERE d.invoice_id = n.invoice_id AND d.document = 'credit_note:' || n.id)`;

/**
 * Store the document in the format its customer receives. When that format
 * refuses it — an invoice from before the check at issue — the PDF is what the
 * customer can have got, and a document without any archive copy would be worse.
 */
function storeForCustomer(db: Database.Database, seller: SellerConfig, invoiceId: number, document: EInvoiceDocument, actor: string): void {
  const format = getCustomer(db, getInvoice(db, invoiceId).customer_id).einvoice_format;
  if (format === 'xrechnung' || format === 'zugferd' || format === 'ebinterface') {
    try {
      storeDocument(db, invoiceId, seller, format, document, actor);
      return;
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
    }
  }
  storeDocument(db, invoiceId, seller, 'pdf', document, actor);
}

const running = new WeakMap<Database.Database, Promise<void>>();

async function send(db: Database.Database, platform: PlatformHooks, seller: SellerConfig, only: { invoiceId: number; actor: string } | null): Promise<void> {
  const archive = platform.archiveDocument;
  if (!archive) return;
  const mine = only ? 'AND invoice_id = ?' : '';
  const args = only ? [only.invoiceId] : [];

  const unstored = db.prepare(`SELECT * FROM (${UNSTORED_SQL}) WHERE 1 = 1 ${mine}`).all(...args) as { invoice_id: number; document: string; note_id: number }[];
  for (const u of unstored) {
    const document: EInvoiceDocument = u.document === 'credit_note' ? { creditNoteId: u.note_id } : (u.document as 'invoice' | 'cancellation');
    try {
      storeForCustomer(db, seller, u.invoice_id, document, only?.actor ?? AUTOMATIC);
    } catch (err) {
      console.warn(`[mod-04] ${u.document} of invoice #${u.invoice_id} could not be built for the archive:`, err);
    }
    // Years of invoices on the first run: let requests in between.
    await new Promise((resolve) => setImmediate(resolve));
  }

  const waiting = db
    .prepare(
      `SELECT d.id FROM issued_documents d LEFT JOIN archive_deliveries a ON a.issued_document_id = d.id
       WHERE a.archived_at IS NULL ${mine} ORDER BY d.id`,
    )
    .pluck()
    .all(...args) as number[];
  let refused = 0;
  for (const id of waiting) {
    const file = db.prepare('SELECT filename, content_type, content, sha256 FROM issued_documents WHERE id = ?').get(id) as {
      filename: string;
      content_type: string;
      content: Buffer;
      sha256: string;
    };
    let error: string | null = null;
    try {
      const sha256 = await archive({ filename: file.filename, contentType: file.content_type, content: file.content });
      if (sha256 !== undefined && sha256 !== file.sha256) error = 'The archive stored other bytes than it was sent';
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    db.prepare(
      `INSERT INTO archive_deliveries (issued_document_id, archived_at, attempts, last_attempt_at, last_error) VALUES (@id, @archived, 1, @now, @error)
       ON CONFLICT (issued_document_id) DO UPDATE SET archived_at = @archived, attempts = attempts + 1, last_attempt_at = @now, last_error = @error`,
    ).run({ id, archived: error === null ? nowIso() : null, now: nowIso(), error });
    if (error === null) refused = 0;
    else {
      console.warn(`[mod-04] archiving ${file.filename} failed, it is tried again:`, error);
      refused += 1;
      if (refused >= GIVE_UP_AFTER) return;
    }
  }
}

/** Bring the archive up to date. Never throws; one run at a time. */
export function sendToArchive(db: Database.Database, platform: PlatformHooks, seller: SellerConfig): Promise<void> {
  const next = (running.get(db) ?? Promise.resolve())
    .then(() => send(db, platform, seller, null))
    .catch((err) => console.warn('[mod-04] archiving failed:', err));
  running.set(db, next);
  return next;
}

/** Right after an invoice, a cancellation or a credit note was issued: its documents, without waiting for a catch-up under way. */
export async function archiveInvoice(db: Database.Database, platform: PlatformHooks, seller: SellerConfig, invoiceId: number, actor: string): Promise<void> {
  try {
    await send(db, platform, seller, { invoiceId, actor });
  } catch (err) {
    // A platform side-effect must never fail the invoice itself.
    console.warn('[mod-04] archiving failed:', err);
  }
}

export function startArchive(db: Database.Database, platform: PlatformHooks, seller: SellerConfig, intervalMs = ARCHIVE_RETRY_MS): () => void {
  void sendToArchive(db, platform, seller);
  const timer = setInterval(() => void sendToArchive(db, platform, seller), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export interface ArchiveStatus {
  configured: boolean;
  /** Stored files PS-06 has taken. */
  archived: number;
  /** Issued documents it has not: refused, or not sent yet. */
  waiting: number;
  /** Of those, how many it was sent and did not take. */
  failing: number;
  last_error: string | null;
}

export function archiveStatus(db: Database.Database, platform: PlatformHooks): ArchiveStatus {
  const row = db
    .prepare(
      `SELECT COUNT(a.archived_at) AS archived, COUNT(*) - COUNT(a.archived_at) AS waiting, COUNT(a.last_error) AS failing
       FROM issued_documents d LEFT JOIN archive_deliveries a ON a.issued_document_id = d.id`,
    )
    .get() as { archived: number; waiting: number; failing: number };
  const unstored = db.prepare(`SELECT COUNT(*) FROM (${UNSTORED_SQL})`).pluck().get() as number;
  const last = db.prepare('SELECT last_error FROM archive_deliveries WHERE last_error IS NOT NULL ORDER BY last_attempt_at DESC LIMIT 1').pluck().get() as string | undefined;
  return { configured: platform.archiveDocument !== undefined, ...row, waiting: row.waiting + unstored, last_error: last ?? null };
}
