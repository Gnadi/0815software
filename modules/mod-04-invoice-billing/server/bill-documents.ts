import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { BillDocument, FieldError } from '../shared/types.js';
import { msg } from '../shared/i18n.js';
import { DomainError, nowIso } from './invoices.js';

/**
 * The supplier's invoice as it arrived.
 *
 * An incoming e-invoice IS its XML: § 14b UStG and the GoBD want it kept in
 * the format it came in, unaltered and readable by machine for eight years.
 * The bill used to keep only its SHA-256, which proves a file somebody else
 * still has. Now the bytes are stored with the bill, and the schema's triggers
 * refuse to change or delete them (server/db.ts).
 */

/** What PS-15 reads at most, and what the screen lets through. */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

export interface IncomingDocument {
  filename: string;
  contentType: string;
  content: Buffer;
  sha256: string;
}

/** What the bytes are, not what the upload calls them; null for anything a supplier does not send an invoice as. */
function typeOf(content: Buffer): string | null {
  if (content.subarray(0, 1024).includes('%PDF-')) return 'application/pdf';
  if (content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (content.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  // XML in UTF-16 carries a byte-order mark; everything else here is text without a NUL.
  const utf16 = (content[0] === 0xff && content[1] === 0xfe) || (content[0] === 0xfe && content[1] === 0xff);
  if (!utf16 && content.includes(0)) return null;
  const head = content.subarray(0, 512).toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '').trimStart();
  return head.startsWith('<') || utf16 ? 'application/xml' : 'text/plain';
}

/** Read an upload `{content_base64, filename}`; `expected` is the SHA-256 the bill names, when it names one. */
export function readIncomingDocument(raw: unknown, expected: string | null = null): IncomingDocument {
  const refuse = (message: string): never => {
    throw new DomainError(422, 'Validation failed', [{ field: 'document', message }] satisfies FieldError[]);
  };
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const base64 = typeof o.content_base64 === 'string' ? o.content_base64 : '';
  if (base64 === '' || !/^[A-Za-z0-9+/\s]+={0,2}\s*$/.test(base64)) refuse(msg('document.content_base64 is the file, in base64'));
  const content = Buffer.from(base64, 'base64');
  if (content.length === 0) refuse(msg('The document is empty'));
  if (content.length > MAX_DOCUMENT_BYTES) refuse(msg('The document is larger than 10 MB'));
  const contentType = typeOf(content) ?? refuse(msg('The document is a PDF, an XML e-invoice, a scan (PNG, JPEG) or text'));
  const sha256 = createHash('sha256').update(content).digest('hex');
  // The figures were read from one file; another beside them would be kept as their proof.
  if (expected !== null && expected !== sha256) refuse(msg('This is not the document the bill was read from'));
  const name = typeof o.filename === 'string' ? o.filename.replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim().slice(0, 200) : '';
  return { filename: name || 'document', contentType, content, sha256 };
}

/** Keep it with the bill. The same file twice is the same document. */
export function addBillDocument(db: Database.Database, billId: number, document: IncomingDocument, actor: string): void {
  db.prepare(
    `INSERT INTO bill_documents (bill_id, filename, content_type, content, sha256, size, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (bill_id, sha256) DO NOTHING`,
  ).run(billId, document.filename, document.contentType, document.content, document.sha256, document.content.length, nowIso(), actor);
}

/** The documents of these bills, without their bytes. */
export function documentsOfBills(db: Database.Database, billIds: number[]): Map<number, BillDocument[]> {
  const byBill = new Map<number, BillDocument[]>();
  const rows = db
    .prepare(
      `SELECT bill_id, id, filename, content_type, sha256, size, created_at, created_by FROM bill_documents
       WHERE bill_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
    )
    .all(JSON.stringify(billIds)) as (BillDocument & { bill_id: number })[];
  for (const { bill_id, ...document } of rows) byBill.set(bill_id, [...(byBill.get(bill_id) ?? []), document]);
  return byBill;
}

/** The file as it arrived. Checked against its hash: a damaged original must not pass for the original. */
export function billDocument(db: Database.Database, billId: number, id: number): BillDocument & { content: Buffer } {
  const row = db.prepare('SELECT * FROM bill_documents WHERE id = ? AND bill_id = ?').get(id, billId) as (BillDocument & { content: Buffer }) | undefined;
  if (!row) throw new DomainError(404, 'Document not found');
  if (createHash('sha256').update(row.content).digest('hex') !== row.sha256) {
    throw new DomainError(500, 'The stored document is damaged — restore it from a backup');
  }
  return row;
}
