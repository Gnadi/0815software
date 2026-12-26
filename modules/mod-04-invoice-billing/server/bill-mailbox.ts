import type Database from 'better-sqlite3';
import type { MailAttachment, MailMessage } from '@0815software/platform-clients';
import type { BillMailboxPoll, BillMailboxSettings, BillMailboxStatus, FieldError } from '../shared/types.js';
import { msg } from '../shared/i18n.js';
import { MAX_DOCUMENT_BYTES, readIncomingDocument, type IncomingDocument } from './bill-documents.js';
import { pruneIncoming } from './incoming-documents.js';
import { DomainError, nowIso } from './invoices.js';
import type { PlatformHooks } from './platform.js';

/**
 * The mailbox suppliers send their invoices to: PS-05 reads it over IMAP and
 * hands over the unread mail parsed; this file keeps the attachments that can
 * be an invoice for a person to look at (server/incoming-documents.ts), then
 * tells PS-05 which messages it has, so they are marked read. Switched on in
 * the settings (`manage`), and only with INTEGRATION_URL and the platform
 * service token set. The same bridge MOD-12 reads its support mailbox with.
 *
 * - **Nothing becomes a bill here**, and nothing is read out of a document
 *   either: that may cost a model call, and a stranger could cause as many as
 *   they can send mails.
 * - **The sender chooses nothing.** Who wrote is kept for a person to see; the
 *   creditor and the account come from the document, against what is on file.
 * - **Once.** Every message is recorded by its Message-ID, in the transaction
 *   that stores its files. Should the acknowledgement not reach the mailbox,
 *   the next poll sees the message again and recognises it.
 * - **Machines are welcome.** Suppliers' invoices are sent by programs, so
 *   unlike in MOD-12 `automated` mail is taken like any other.
 * - **A message without a usable file is recorded with the reason**, and a bad
 *   one does not block the box.
 */

const BATCH = 20;
/** More than any supplier sends at once: a mail is no way to fill the disk. */
const FILES_PER_MAIL = 20;

export const DEFAULT_MAILBOX_SETTINGS: BillMailboxSettings = { enabled: false, connection_id: null, poll_seconds: 300, retention_days: 180 };

export function readMailboxSettings(db: Database.Database): BillMailboxSettings & { updated_at: string | null; updated_by: string | null } {
  const row = db.prepare('SELECT settings, updated_at, updated_by FROM bill_mailbox_settings WHERE id = 1').get() as { settings: string; updated_at: string; updated_by: string } | undefined;
  const stored = row ? (JSON.parse(row.settings) as Partial<BillMailboxSettings>) : {};
  return { ...DEFAULT_MAILBOX_SETTINGS, ...stored, updated_at: row?.updated_at ?? null, updated_by: row?.updated_by ?? null };
}

/** Merge a partial update into the settings and validate the result. */
export function writeMailboxSettings(db: Database.Database, input: Record<string, unknown>, actor: string): void {
  const { updated_at: _at, updated_by: _by, ...next } = readMailboxSettings(db);
  const errors: FieldError[] = [];
  const whole = (field: 'connection_id' | 'poll_seconds' | 'retention_days', min: number, max: number, message: string) => {
    const value = input[field];
    if (value === undefined) return;
    if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) next[field] = value;
    else errors.push({ field, message });
  };
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') errors.push({ field: 'enabled', message: 'enabled is true or false' });
    next.enabled = input.enabled === true;
  }
  if (input.connection_id === null) next.connection_id = null;
  else whole('connection_id', 1, 2_147_483_647, 'connection_id is a mailbox connection of PS-05');
  whole('poll_seconds', 30, 3600, 'Read it every 30 to 3600 seconds');
  // A month at least: shorter, and a holiday is enough to lose an invoice.
  whole('retention_days', 30, 3650, 'Keep what became no bill for 30 to 3650 days');
  if (next.enabled && next.connection_id === null) errors.push({ field: 'connection_id', message: 'Choose the mailbox to read first' });
  if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);
  db.prepare(
    `INSERT INTO bill_mailbox_settings (id, settings, updated_at, updated_by) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).run(JSON.stringify(next), nowIso(), actor);
}

const megabytes = (bytes: number) => `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`;

/** The file, or why it cannot be an invoice. */
function usable(f: MailAttachment): IncomingDocument | string {
  // An embedded image is the signature's logo far more often than a scan.
  if (f.inline && f.content_type.startsWith('image/')) return msg('a picture inside the text');
  if (f.size > MAX_DOCUMENT_BYTES) return msg(`${megabytes(f.size)}, more than ${megabytes(MAX_DOCUMENT_BYTES)}`);
  let document: IncomingDocument;
  try {
    document = readIncomingDocument({ content_base64: f.content_base64, filename: f.filename });
  } catch (err) {
    if (err instanceof DomainError) return err.details[0]?.message ?? err.message;
    throw err;
  }
  // What the upload button also takes — text, and whatever starts with "<" — is
  // in a mail a note, a web page or a drawing.
  const head = document.content.subarray(0, 512).toString('latin1').replaceAll('\0', '');
  const saysXml = /<\?xml/i.test(head) || /\.xml$/i.test(f.filename) || /\bxml$/i.test(f.content_type);
  const isPage = /<(!doctype\s+html|html|svg)\b/i.test(head);
  if (document.contentType === 'text/plain' || (document.contentType === 'application/xml' && (!saysXml || isPage))) return msg('not a PDF, an XML e-invoice or a scan (PNG, JPEG)');
  return document;
}

function takeFiles(m: MailMessage): { files: IncomingDocument[]; leftOut: string | null } {
  if (m.body_omitted) return { files: [], leftOut: msg(`The message (${megabytes(m.size)}) is too large, or could not be read`) };
  if (m.attachments.length === 0) return { files: [], leftOut: msg('No attachment') };
  const files: IncomingDocument[] = [];
  const notes: string[] = [];
  for (const f of m.attachments) {
    const result = files.length >= FILES_PER_MAIL ? msg(`more than ${FILES_PER_MAIL} files`) : usable(f);
    if (typeof result === 'string') notes.push(`${f.filename || msg('unnamed file')} (${result})`);
    // The same file twice in one mail is one document.
    else if (!files.some((x) => x.sha256 === result.sha256)) files.push(result);
  }
  return { files, leftOut: notes.length > 0 ? notes.join('; ').slice(0, 1000) : null };
}

interface KnownMail {
  id: number;
  connection_id: number;
  uidvalidity: number;
  uid: number;
  left_out: string | null;
}

/** Keep one message and its files. Null for a message taken before, else how many documents it brought. */
export function ingestMail(db: Database.Database, connectionId: number, uidvalidity: number, m: MailMessage): number | null {
  const place = `uid:${connectionId}:${uidvalidity}:${m.uid}`;
  const byId = m.message_id ? `mid:${m.message_id.toLowerCase()}` : place;
  const find = (k: string) => db.prepare('SELECT id, connection_id, uidvalidity, uid, left_out FROM incoming_mails WHERE dedupe_key = ?').get(k) as KnownMail | undefined;
  const known = find(byId);
  if (known && known.connection_id === connectionId && known.uidvalidity === uidvalidity && known.uid === m.uid) return null;
  // The Message-ID is on record for another message: should this one be a mail
  // of its own (below), its place in the mailbox tells the two apart.
  const key = known ? `${byId} ${place}` : byId;
  if (known && find(key)) return null;

  const store = (files: IncomingDocument[], leftOut: string | null): number =>
    db.transaction(() => {
      const at = nowIso();
      const sent = m.date === null || Number.isNaN(Date.parse(m.date)) ? null : new Date(m.date).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const mailId = db
        .prepare(
          `INSERT INTO incoming_mails (dedupe_key, message_id, connection_id, uidvalidity, uid, from_name, from_address, subject, sent_at, received_at, left_out)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(key, m.message_id, connectionId, uidvalidity, m.uid, m.from?.name?.slice(0, 200) ?? null, m.from?.address.slice(0, 320) ?? null, m.subject.slice(0, 300), sent, at, leftOut).lastInsertRowid;
      const insert = db.prepare('INSERT INTO incoming_documents (mail_id, filename, content_type, content, sha256, size, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const f of files) insert.run(mailId, f.filename, f.contentType, f.content, f.sha256, f.content.length, at);
      return files.length;
    })();

  try {
    const { files, leftOut } = takeFiles(m);
    if (known) {
      // Another copy of the message, in this mailbox or its predecessor — unless
      // it brings something the first did not: some billing programs put the
      // same Message-ID on every mail, and the second invoice must not vanish.
      const had = new Set(db.prepare('SELECT sha256 FROM incoming_documents WHERE mail_id = ?').pluck().all(known.id) as string[]);
      if (leftOut === known.left_out && files.every((f) => had.has(f.sha256))) return null;
    }
    return store(files, leftOut);
  } catch (err) {
    // Recorded and acknowledged, so that it does not come back for ever. Should
    // even this fail, the database is what is broken: the message stays unread.
    return store([], `${msg('Could not be taken over')}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1000));
  }
}

export interface BillMailboxPoller {
  poll(): Promise<BillMailboxPoll>;
  /** What the Bills screen says about the mailbox; asks nobody. */
  lastPoll(): BillMailboxStatus['last_poll'];
  status(): Promise<BillMailboxStatus>;
  /** The in-process tick; returns the function that stops it. */
  start(tickMs?: number): () => void;
}

export function createBillMailboxPoller(db: Database.Database, platform: PlatformHooks): BillMailboxPoller {
  let lastPoll: BillMailboxStatus['last_poll'] = null;
  let running = false;

  const poll = async (): Promise<BillMailboxPoll> => {
    const api = platform.mailbox;
    if (!api) throw new DomainError(501, 'The mailbox needs PS-05 — set INTEGRATION_URL and PLATFORM_SERVICE_TOKEN');
    const { connection_id } = readMailboxSettings(db);
    if (connection_id === null) throw new DomainError(409, 'Choose the mailbox to read first');
    if (running) throw new DomainError(409, 'The mailbox is being read right now');
    running = true;
    const at = nowIso();
    try {
      const batch = await api.fetch(connection_id, BATCH);
      const result: BillMailboxPoll = { messages: batch.messages.length, documents: 0, without_document: 0, taken_before: 0, remaining: batch.remaining };
      for (const m of batch.messages) {
        const documents = ingestMail(db, connection_id, batch.uidvalidity, m);
        if (documents === null) result.taken_before++;
        else if (documents === 0) result.without_document++;
        else result.documents += documents;
      }
      // Only now is the mailbox told: should this fail, the messages come back
      // next time and are recognised as taken over.
      if (batch.messages.length > 0) await api.ack(connection_id, batch.uidvalidity, batch.messages.map((m) => m.uid));
      lastPoll = { at, ok: true, messages: batch.messages.length, error: null };
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lastPoll = { at, ok: false, messages: 0, error: message };
      throw new DomainError(502, `The mailbox could not be read: ${message}`);
    } finally {
      running = false;
    }
  };

  return {
    poll,
    lastPoll: () => lastPoll,
    async status() {
      let connections: BillMailboxStatus['connections'] = [];
      let connectionsError: string | null = null;
      if (platform.mailbox) {
        try {
          connections = await platform.mailbox.connections();
        } catch (err) {
          connectionsError = err instanceof Error ? err.message : String(err);
        }
      }
      return { configured: platform.mailbox !== undefined, ...readMailboxSettings(db), connections, connections_error: connectionsError, last_poll: lastPoll };
    },
    start(tickMs = 15_000) {
      if (!platform.mailbox) return () => undefined;
      const timer = setInterval(() => {
        const { enabled, connection_id, poll_seconds } = readMailboxSettings(db);
        if (!enabled || connection_id === null || running) return;
        if (lastPoll && Date.parse(lastPoll.at) + poll_seconds * 1000 > Date.now()) return;
        poll().catch((err) => console.warn('[mod-04] mailbox poll failed:', err instanceof Error ? err.message : err));
      }, tickMs);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}

/** Whether the mailbox is still read or not: what came in earlier is deleted when its time is up. */
export function startIncomingRetention(db: Database.Database, intervalMs = 6 * 3_600_000): () => void {
  const run = () => {
    try {
      const { documents, mails } = pruneIncoming(db, readMailboxSettings(db).retention_days);
      if (documents + mails > 0) console.log(`[mod-04] retention: deleted ${documents} incoming document(s) that became no bill, and ${mails} mail record(s)`);
    } catch (err) {
      console.warn('[mod-04] retention of incoming documents failed:', err);
    }
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
