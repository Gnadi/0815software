import { ServiceError } from '@0815software/platform-clients';
import type Database from 'better-sqlite3';
import type { SellerConfig } from './config.js';
import { sellerParty, storeDocument, type EInvoiceDocument } from './einvoice-data.js';
import { DomainError, getCustomer, getInvoice, nowIso } from './invoices.js';
import type { PlatformHooks } from './platform.js';
import { keepUntil } from './retention.js';

/**
 * The second copy of every issued document, in PS-06.
 *
 * It used to be one best-effort call at issue. An outage at that moment left
 * the invoice out of the archive for good, and nothing said so — nor that a
 * PS-06 without the bucket had answered 404 to every one of them. So what has
 * to be there is derived from what was issued, what arrived is written down,
 * and the difference is sent again until it is empty: invoices from before the
 * archive was wired included.
 *
 * Each goes with the day the law wants it kept until (server/retention.ts), and
 * PS-06 lets nobody replace or delete it before. Invoice, cancellation and
 * credit note are vouchers: 8 years in Germany (§ 147 Abs. 1 Nr. 4, Abs. 3 AO,
 * § 14b Abs. 1 UStG), 7 in Austria (§ 132 Abs. 1 BAO), from the end of the year
 * on the document. What the archive took without a day, or with an earlier one
 * than today's settings ask for, is sent again; it can only be kept longer.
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

/** Every stored document with the date printed on it, from which its period runs. */
const DATED_SQL = `
  SELECT d.id, a.archived_at, a.retain_until,
         CASE d.document WHEN 'invoice' THEN i.issue_date
                         WHEN 'cancellation' THEN COALESCE(i.cancelled_on, i.issue_date)
                         ELSE (SELECT n.issue_date FROM credit_notes n WHERE n.id = CAST(substr(d.document, 13) AS INTEGER)) END AS dated
    FROM issued_documents d JOIN invoices i ON i.id = d.invoice_id LEFT JOIN archive_deliveries a ON a.issued_document_id = d.id`;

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

  const country = sellerParty(seller).country;
  const stored = db.prepare(`${DATED_SQL} WHERE 1 = 1 ${mine} ORDER BY d.id`).all(...args) as {
    id: number;
    archived_at: string | null;
    retain_until: string | null;
    dated: string;
  }[];
  let refused = 0;
  for (const { id, dated } of stored.filter((d) => d.archived_at === null)) {
    const sent = await deliver(db, archive, id, keepUntil(dated, country));
    if (sent.error === null) refused = 0;
    // Other bytes under this name: true of this document, not of the archive.
    else if (!sent.conflict) {
      refused += 1;
      if (refused >= GIVE_UP_AFTER) return;
    }
  }

  if (only) return;
  for (const { id, dated, retain_until } of stored.filter((d) => d.archived_at !== null)) {
    const until = keepUntil(dated, country);
    if (retain_until !== null && retain_until >= until) continue;
    const sent = await deliver(db, archive, id, until);
    // Away, or older than retention: nobody gains from sending it the rest. The next round asks again.
    if ((sent.error !== null && !sent.conflict) || sent.retainUntil === null) return;
  }
}

/** Send one stored document and write down what became of it. */
async function deliver(
  db: Database.Database,
  archive: NonNullable<PlatformHooks['archiveDocument']>,
  id: number,
  retainUntil: string,
): Promise<{ error: string | null; conflict: boolean; retainUntil: string | null }> {
  const file = db.prepare('SELECT filename, content_type, content, sha256 FROM issued_documents WHERE id = ?').get(id) as {
    filename: string;
    content_type: string;
    content: Buffer;
    sha256: string;
  };
  let error: string | null = null;
  let conflict = false;
  let held: string | null = null;
  try {
    const receipt = await archive({ filename: file.filename, contentType: file.content_type, content: file.content, retainUntil });
    held = receipt.retainUntil;
    if (receipt.sha256 !== undefined && receipt.sha256 !== file.sha256) error = 'The archive stored other bytes than it was sent';
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    conflict = err instanceof ServiceError && err.status === 409;
  }
  // A copy it took once is still there when it is away while asked to keep it
  // longer; that it holds other bytes says there is none.
  db.prepare(
    `INSERT INTO archive_deliveries (issued_document_id, archived_at, attempts, last_attempt_at, last_error, retain_until)
     VALUES (@id, CASE WHEN @error IS NULL THEN @now END, 1, @now, @error, @held)
     ON CONFLICT (issued_document_id) DO UPDATE SET
       archived_at = CASE WHEN @error IS NULL THEN COALESCE(archived_at, @now) WHEN @away THEN archived_at END,
       attempts = attempts + 1, last_attempt_at = @now,
       last_error = CASE WHEN @away AND archived_at IS NOT NULL THEN last_error ELSE @error END,
       retain_until = COALESCE(@held, retain_until)`,
  ).run({ id, now: nowIso(), error, held, away: error !== null && !conflict && held === null ? 1 : 0 });
  if (error !== null) console.warn(`[mod-04] archiving ${file.filename} failed, it is tried again:`, error);
  return { error, conflict, retainUntil: held };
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
