import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { IncomingBillDocument, IncomingMail, IncomingState } from '../shared/types.js';
import { INCOMING_STATES } from '../shared/types.js';
import { addBillDocument, type IncomingDocument } from './bill-documents.js';
import { DomainError, nowIso } from './invoices.js';
import type { Page, PageResult } from './paging.js';

/**
 * Supplier invoices that came in by mail (server/bill-mailbox.ts) and wait
 * for a person.
 *
 * None of them is a bill. A mail proves neither its sender nor its content,
 * so what arrives here has no effect on what is owed or paid until somebody
 * opens the document, checks the form and saves — or sets the document aside
 * and says why. Both are kept in `incoming_decisions`, append-only, and where a
 * document stands is derived from the last of them:
 *
 *   waiting     nobody has decided yet
 *   duplicate   the same bytes are here already, waiting, entered, or on a bill
 *   billed      became the bill named beside it, which carries the original
 *   set_aside   not to be entered; the reason and the person are kept
 */

/**
 * The same bytes, received earlier — as long as that explains this copy. It
 * does not once the earlier one is settled without a bill to show for it: a
 * copy that arrives AFTER it was set aside waits like any other, as the
 * supplier may be asking again for good reason, and so does one whose bill was
 * cancelled. Copies that were here when it was set aside are settled with it,
 * and hide a later one no more than it does itself.
 */
const EARLIER_SQL = `
  SELECT 1 FROM incoming_documents e
  LEFT JOIN incoming_decisions el ON el.id = (SELECT MAX(id) FROM incoming_decisions WHERE document_id = e.id)
  WHERE e.sha256 = i.sha256 AND e.id < i.id
    AND NOT (el.decision IS 'set_aside' AND el.at <= i.received_at)
    AND NOT (el.decision IS 'billed' AND EXISTS (SELECT 1 FROM bills eb WHERE eb.id = el.bill_id AND eb.cancelled_at IS NOT NULL))
    AND NOT (el.decision IS NULL AND EXISTS (
      SELECT 1 FROM incoming_documents f
      JOIN incoming_decisions fl ON fl.id = (SELECT MAX(id) FROM incoming_decisions WHERE document_id = f.id)
      WHERE f.sha256 = e.sha256 AND f.id < e.id AND fl.decision = 'set_aside' AND fl.at > e.received_at AND fl.at <= i.received_at))`;

/** The bill these bytes are on already. A cancelled one bills nothing. */
const ON_BILL_SQL = `
  SELECT MIN(b2.id) FROM bills b2
  WHERE b2.cancelled_at IS NULL
    AND b2.id IN (SELECT bill_id FROM bill_documents WHERE sha256 = i.sha256 UNION SELECT id FROM bills WHERE document_sha256 = i.sha256)`;

const ROWS_SQL = `
  SELECT i.id, i.mail_id, i.filename, i.content_type, i.sha256, i.size, i.received_at,
         m.from_name, m.from_address, m.subject, m.sent_at, m.left_out,
         (SELECT COUNT(*) FROM incoming_documents s WHERE s.mail_id = i.mail_id) AS files_in_mail,
         l.decision, l.reason, l.actor AS decided_by, l.at AS decided_at, l.bill_id, b.reference AS bill_reference,
         (SELECT MAX(id) FROM incoming_documents e WHERE e.sha256 = i.sha256 AND e.id < i.id) AS earlier_id,
         (${ON_BILL_SQL}) AS on_bill,
         CASE WHEN l.decision = 'billed' THEN 'billed'
              WHEN l.decision = 'set_aside' THEN 'set_aside'
              WHEN l.decision IS NULL AND (EXISTS (${EARLIER_SQL}) OR (${ON_BILL_SQL}) IS NOT NULL) THEN 'duplicate'
              ELSE 'waiting' END AS state
  FROM incoming_documents i
  JOIN incoming_mails m ON m.id = i.mail_id
  LEFT JOIN incoming_decisions l ON l.id = (SELECT MAX(id) FROM incoming_decisions WHERE document_id = i.id)
  LEFT JOIN bills b ON b.id = l.bill_id`;

type Row = Omit<IncomingBillDocument, 'earlier' | 'deleted_on'> & { earlier_id: number | null; decision: string | null };

const plusDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

function toDocuments(db: Database.Database, rows: Row[], retentionDays: number): IncomingBillDocument[] {
  const ids = [...new Set(rows.flatMap((r) => (r.earlier_id === null ? [] : [r.earlier_id])))];
  const earlier = new Map(
    (db.prepare(`SELECT * FROM (${ROWS_SQL}) WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as Row[]).map((r) => [r.id, r]),
  );
  return rows.map(({ earlier_id, decision: _decision, ...row }) => {
    const e = earlier_id === null ? undefined : earlier.get(earlier_id);
    return {
      ...row,
      earlier: e ? { id: e.id, received_at: e.received_at, state: e.state, reason: e.reason, decided_by: e.decided_by, bill_id: e.bill_id, bill_reference: e.bill_reference } : null,
      deleted_on: row.state === 'billed' ? null : plusDays(row.decided_at ?? row.received_at, retentionDays),
    };
  });
}

export function isIncomingState(value: string): value is IncomingState {
  return (INCOMING_STATES as readonly string[]).includes(value);
}

/** One page, oldest first while they wait — newest first once they are dealt with. */
export function listIncoming(db: Database.Database, state: IncomingState | null, page: Page, retentionDays: number): PageResult<IncomingBillDocument> {
  const where = 'WHERE (@state IS NULL OR state = @state)';
  const order = state === 'waiting' ? 'id' : 'id DESC';
  const rows = db.prepare(`SELECT * FROM (${ROWS_SQL}) ${where} ORDER BY ${order} LIMIT @limit OFFSET @offset`).all({ state, ...page }) as Row[];
  const total = db.prepare(`SELECT COUNT(*) FROM (${ROWS_SQL}) ${where}`).pluck().get({ state }) as number;
  return { rows: toDocuments(db, rows, retentionDays), total };
}

/** How many stand where — the numbers on the screen's tabs. */
export function incomingCounts(db: Database.Database): Record<IncomingState, number> & { nothing_usable: number } {
  const counts = { waiting: 0, duplicate: 0, billed: 0, set_aside: 0, nothing_usable: 0 };
  for (const { state, n } of db.prepare(`SELECT state, COUNT(*) AS n FROM (${ROWS_SQL}) GROUP BY state`).all() as { state: IncomingState; n: number }[]) counts[state] = n;
  counts.nothing_usable = db.prepare(`SELECT COUNT(*) FROM (${EMPTY_MAILS_SQL})`).pluck().get() as number;
  return counts;
}

/** What waits, for the inbox (server/inbox-rules.ts): how many, and since when the oldest does. */
export function waitingIncoming(db: Database.Database): { count: number; oldest: string | null } {
  return db.prepare(`SELECT COUNT(*) AS count, MIN(COALESCE(decided_at, received_at)) AS oldest FROM (${ROWS_SQL}) WHERE state = 'waiting'`).get() as { count: number; oldest: string | null };
}

export function getIncoming(db: Database.Database, id: number, retentionDays: number): IncomingBillDocument {
  const row = db.prepare(`SELECT * FROM (${ROWS_SQL}) WHERE id = ?`).get(id) as Row | undefined;
  if (!row) throw new DomainError(404, 'Incoming document not found');
  return toDocuments(db, [row], retentionDays)[0]!;
}

/** Mails nothing could be taken from, newest first: the reason is what saves somebody the search. */
const EMPTY_MAILS_SQL = `
  SELECT m.id, m.from_name, m.from_address, m.subject, m.sent_at, m.received_at, m.left_out
  FROM incoming_mails m
  WHERE m.left_out IS NOT NULL AND NOT EXISTS (SELECT 1 FROM incoming_documents i WHERE i.mail_id = m.id)`;

export function listEmptyMails(db: Database.Database, page: Page): PageResult<IncomingMail> {
  const rows = db.prepare(`${EMPTY_MAILS_SQL} ORDER BY m.id DESC LIMIT ? OFFSET ?`).all(page.limit, page.offset) as IncomingMail[];
  return { rows, total: db.prepare(`SELECT COUNT(*) FROM (${EMPTY_MAILS_SQL})`).pluck().get() as number };
}

/** The file as it arrived. Once it is on a bill there is one copy of it, the bill's. */
export function incomingFile(db: Database.Database, id: number): IncomingDocument {
  const row = db
    .prepare(
      `SELECT i.filename, i.content_type AS contentType, COALESCE(i.content, (SELECT d.content FROM bill_documents d JOIN incoming_decisions l ON l.bill_id = d.bill_id
                                               WHERE l.document_id = i.id AND d.sha256 = i.sha256)) AS content, i.sha256
       FROM incoming_documents i WHERE i.id = ?`,
    )
    .get(id) as { filename: string; contentType: string; content: Buffer | null; sha256: string } | undefined;
  if (!row) throw new DomainError(404, 'Incoming document not found');
  if (row.content === null || createHash('sha256').update(row.content).digest('hex') !== row.sha256) {
    throw new DomainError(500, 'The stored document is damaged — restore it from a backup');
  }
  return { filename: row.filename, contentType: row.contentType, content: row.content, sha256: row.sha256 };
}

function decide(db: Database.Database, id: number, decision: 'set_aside' | 'reopened' | 'billed', more: { reason?: string; billId?: number }, actor: string): void {
  db.prepare('INSERT INTO incoming_decisions (document_id, decision, bill_id, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?)').run(id, decision, more.billId ?? null, more.reason ?? null, actor, nowIso());
}

function requireUndecided(db: Database.Database, id: number): void {
  const doc = getIncoming(db, id, 0);
  if (doc.state === 'billed') throw new DomainError(409, `This document became bill #${doc.bill_id} already`);
  if (doc.state === 'set_aside') throw new DomainError(409, `${doc.decided_by} set this document aside: ${doc.reason}`);
}

/** What `POST /api/bills` keeps with the bill when it names an incoming document. */
export function documentToBill(db: Database.Database, id: number, expected: string | null): IncomingDocument {
  requireUndecided(db, id);
  const file = incomingFile(db, id);
  if (expected !== null && expected !== file.sha256) throw new DomainError(422, 'Validation failed', [{ field: 'document_sha256', message: 'This is not the document the bill was read from' }]);
  return file;
}

/** Inside the transaction that made the bill: it takes the original over, and the incoming document is done. */
export function billIncoming(db: Database.Database, id: number, billId: number, document: IncomingDocument, actor: string): void {
  addBillDocument(db, billId, document, actor);
  decide(db, id, 'billed', { billId }, actor);
  db.prepare('UPDATE incoming_documents SET content = NULL WHERE id = ?').run(id);
}

export function setIncomingAside(db: Database.Database, id: number, reason: string, actor: string): void {
  db.transaction(() => {
    requireUndecided(db, id);
    decide(db, id, 'set_aside', { reason }, actor);
  })();
}

/** Set aside by mistake: back to the ones that wait. */
export function reopenIncoming(db: Database.Database, id: number, actor: string): void {
  db.transaction(() => {
    if (getIncoming(db, id, 0).state !== 'set_aside') throw new DomainError(409, 'Only a document that was set aside can be put back');
    decide(db, id, 'reopened', {}, actor);
  })();
}

/** Through which mail a bill's original came, by bill. */
export function incomingOfBills(db: Database.Database, billIds: number[]): Map<number, { id: number; from_address: string | null; subject: string; received_at: string }> {
  const rows = db
    .prepare(
      `SELECT l.bill_id, i.id, m.from_address, m.subject, i.received_at
       FROM incoming_decisions l JOIN incoming_documents i ON i.id = l.document_id JOIN incoming_mails m ON m.id = i.mail_id
       WHERE l.bill_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(billIds)) as { bill_id: number; id: number; from_address: string | null; subject: string; received_at: string }[];
  return new Map(rows.map(({ bill_id, ...mail }) => [bill_id, mail]));
}

/**
 * Delete what never became a bill once the period is over — counted from the
 * last decision, else from the day it came. Such a document is somebody's mail
 * kept for no purpose any more (Art. 5 (1) (e) GDPR); the message itself is
 * still in the mailbox, whose owner decides about it. A document that became a
 * bill stays, with the mail it came in: it is the bill's record.
 */
export function pruneIncoming(db: Database.Database, retentionDays: number, now = nowIso()): { documents: number; mails: number } {
  const cutoff = plusDays(now, -retentionDays);
  return db.transaction(() => {
    const documents = db
      .prepare(`DELETE FROM incoming_documents WHERE id IN (SELECT id FROM (${ROWS_SQL}) WHERE state <> 'billed' AND COALESCE(decided_at, received_at) <= ?)`)
      .run(cutoff).changes;
    const mails = db
      .prepare('DELETE FROM incoming_mails WHERE received_at <= ? AND NOT EXISTS (SELECT 1 FROM incoming_documents i WHERE i.mail_id = incoming_mails.id)')
      .run(cutoff).changes;
    return { documents, mails };
  })();
}
