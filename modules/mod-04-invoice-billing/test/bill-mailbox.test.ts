import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel, InvoiceExtraction, MailAttachment, MailMessage, ReadInvoiceInput } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import type { SellerConfig } from '../server/config.js';
import { startIncomingRetention, type BillMailboxPoller } from '../server/bill-mailbox.js';
import { pruneIncoming } from '../server/incoming-documents.js';
import { collectInbox } from '../server/inbox-rules.js';
import { buildPlatform, noopPlatform, OfferFetchError, type PlatformHooks } from '../server/platform.js';
import type { IncomingBillDocument, IncomingMail } from '../shared/types.js';

/**
 * Supplier invoices from a mailbox (server/bill-mailbox.ts,
 * server/incoming-documents.ts) against a stand-in for PS-05: each message is
 * taken once and none becomes a bill by itself; a person enters a document or
 * sets it aside; what became no bill is deleted in time.
 */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false };
const seller: SellerConfig = { name: 'Muster GmbH', addressLines: ['Weg 1'], vatId: 'ATU12345678', iban: 'AT611904300234573201', bic: 'BKAUATWW' };
const SUPPLIER_IBAN = 'AT962011182202120077';
const OTHER_IBAN = 'DE89370400440532013000';

const pdf = (text: string) => Buffer.from(`%PDF-1.7\n${text}`);
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const file = (content: Buffer | string, over: Partial<MailAttachment> = {}): MailAttachment => {
  const bytes = Buffer.from(content);
  return { filename: 'rechnung.pdf', content_type: 'application/pdf', size: bytes.length, inline: false, content_id: null, content_base64: bytes.toString('base64'), ...over };
};
const mail = (uid: number, attachments: MailAttachment[], over: Partial<MailMessage> = {}): MailMessage => ({
  uid,
  size: 500,
  body_omitted: false,
  message_id: `m${uid}@lieferant.example`,
  from: { name: 'Lieferant', address: 'rechnung@lieferant.example' },
  reply_to: null,
  to: [{ name: null, address: 'rechnungen@firma.example' }],
  subject: `Ihre Rechnung ${uid}`,
  date: '2026-12-01T08:00:00Z',
  in_reply_to: null,
  references: [],
  text: 'Anbei.',
  // Suppliers' programs send them; MOD-12 ignores such mail, this module must not.
  automated: 'auto-generated',
  attachments,
  ...over,
});

let db: Database.Database;
let app: Express;
let inbox: MailMessage[];
let acked: { uidvalidity: number; uids: number[] }[];
let away: boolean;
let ackFails: boolean;
let asked: ReadInvoiceInput[];
let readIban: string;

const ps05: NonNullable<PlatformHooks['mailbox']> = {
  async connections() {
    if (away) throw new Error('PS-05 is down');
    return [{ id: 7, name: 'Rechnungen', account: 'rechnungen@firma.example', status: 'connected' }];
  },
  async probe() {
    return { mailbox: 'INBOX', uidvalidity: 99, exists: inbox.length, unseen: inbox.length };
  },
  async fetch(_id, limit) {
    if (away) throw new Error('PS-05 is down');
    return { mailbox: 'INBOX', uidvalidity: 99, messages: inbox.slice(0, limit), remaining: Math.max(0, inbox.length - limit) };
  },
  async ack(_id, uidvalidity, uids) {
    if (ackFails) throw new Error('PS-05 went away');
    acked.push({ uidvalidity, uids });
    inbox = inbox.filter((m) => !uids.includes(m.uid));
    return uids.length;
  },
};
const reading: Partial<PlatformHooks> = {
  readingConfigured: true,
  async readInvoice(input) {
    asked.push(input);
    return {
      source: 'text', syntax: null, embedded: false, provider: 'none', model: null,
      fields: {
        document_type: 'invoice', supplier_name: 'Lieferant', supplier_vat_id: null, iban: readIban, bic: null, invoice_number: 'R-1', issue_date: '2026-12-01',
        due_date: '2026-12-15', currency: 'EUR', net_cents: 1000, tax_cents: 200, gross_cents: 1200, payable_cents: 1200, po_number: null, payment_reference: null,
      },
      confidence: {}, lines: [], warnings: [], document_sha256: sha256(Buffer.from(input.content_base64!, 'base64')),
    } as InvoiceExtraction;
  },
};

const as = (access: AccessLevel) => `${COOKIE_NAME}=${openSessions(db, auth).create(`${access}@firma.example`, access)}`;
const get = (url: string, access: AccessLevel = 'edit') => request(app).get(url).set('Cookie', as(access));
const post = (url: string, body: object = {}, access: AccessLevel = 'edit') => request(app).post(url).set('Cookie', as(access)).send(body);
/** The sessions keep the clock they were opened with, so the app is started again under the frozen one. */
const freeze = (now: number): void => {
  vi.useFakeTimers({ toFake: ['Date'], now });
  app = start({ mailbox: ps05, ...reading });
};
const settings = (values: object, access: AccessLevel = 'manage') => request(app).put('/api/settings/bill-mailbox').set('Cookie', as(access)).send(values);
const poll = () => post('/api/settings/bill-mailbox/poll', {}, 'manage');
const incoming = async (state = '') => (await get(`/api/bills/incoming?state=${state}`).expect(200)).body as { documents: IncomingBillDocument[]; total: number; counts: Record<string, number> };
const states = async () => (await incoming()).documents.map((d) => [d.id, d.state]).sort((a, b) => Number(a[0]) - Number(b[0]));
const emptyMails = async () => (await get('/api/bills/incoming-mails').expect(200)).body.mails as IncomingMail[];
const count = (table: string) => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number;
const start = (platform: Partial<PlatformHooks>) => createApp({ db, auth, seller, platform: { ...noopPlatform, ...platform } });
const bill = (creditor: number, extra: object = {}) => ({ creditor_id: creditor, reference: 'R-1', amount_cents: 1200, due_date: '2026-12-15', ...extra });
const addCreditor = async () => (await post('/api/creditors', { name: 'Lieferant', iban: SUPPLIER_IBAN }, 'manage').expect(201)).body.id as number;

beforeEach(async () => {
  db = openDb(':memory:');
  inbox = [];
  acked = [];
  asked = [];
  away = false;
  ackFails = false;
  readIban = SUPPLIER_IBAN;
  app = start({ mailbox: ps05, ...reading });
  await settings({ enabled: true, connection_id: 7 }).expect(200);
});

afterEach(() => vi.useRealTimers());

describe('taking the mail', () => {
  it('keeps the files that can be an invoice, makes no bill, reads nothing, and only then tells the mailbox', async () => {
    const xml = '<?xml version="1.0"?><Invoice/>';
    inbox = [
      mail(1, [
        file(pdf('eins')),
        file(xml, { filename: 'xrechnung.xml', content_type: 'text/xml' }),
        file(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { filename: 'scan.jpg', content_type: 'image/jpeg' }),
        file(Buffer.from([0xff, 0xd8, 0xff, 0xe1]), { filename: 'logo.jpg', content_type: 'image/jpeg', inline: true }),
        file('<!DOCTYPE html><html><body>…', { filename: 'invoice.xml', content_type: 'text/xml' }),
        file('Hallo', { filename: 'notiz.txt', content_type: 'text/plain' }),
      ]),
    ];
    expect((await poll().expect(200)).body).toEqual({ messages: 1, documents: 3, without_document: 0, taken_before: 0, remaining: 0 });
    const { documents, counts } = await incoming('waiting');
    expect(documents.map((d) => [d.filename, d.content_type, d.files_in_mail])).toEqual([
      ['rechnung.pdf', 'application/pdf', 3],
      ['xrechnung.xml', 'application/xml', 3],
      ['scan.jpg', 'image/jpeg', 3],
    ]);
    expect(documents[0]).toMatchObject({ from_address: 'rechnung@lieferant.example', subject: 'Ihre Rechnung 1', sent_at: '2026-12-01T08:00:00Z', sha256: sha256(pdf('eins')) });
    expect(documents[0]!.left_out).toMatch(/logo\.jpg \(a picture inside the text\); invoice\.xml \(not a PDF.*notiz\.txt \(not a PDF/);
    expect(documents[0]).not.toHaveProperty('content');
    expect(counts).toMatchObject({ waiting: 3 });
    expect([count('bills'), count('creditors'), asked.length]).toEqual([0, 0, 0]);
    expect(acked).toEqual([{ uidvalidity: 99, uids: [1] }]);
  });

  it('a message without a usable file is on record with the reason', async () => {
    inbox = [
      mail(1, []),
      mail(2, [file('PK\0\0', { filename: 'rechnung.zip', content_type: 'application/zip' })]),
      mail(3, [], { body_omitted: true, size: 30 * 1024 * 1024 }),
      mail(4, [file('', { filename: 'riesig.pdf', size: 11 * 1024 * 1024 })]),
      // PS-05 said it is small; the bytes say otherwise.
      mail(5, [file(Buffer.concat([pdf(''), Buffer.alloc(10 * 1024 * 1024)]), { filename: 'gelogen.pdf', size: 10 })]),
    ];
    expect((await poll().expect(200)).body).toMatchObject({ documents: 0, without_document: 5 });
    expect((await emptyMails()).map((m) => m.left_out).reverse()).toEqual([
      'No attachment',
      expect.stringMatching(/^rechnung\.zip \(The document is a PDF/),
      'The message (30 MB) is too large, or could not be read',
      'riesig.pdf (11 MB, more than 10 MB)',
      'gelogen.pdf (The document is larger than 10 MB)',
    ]);
    expect((await incoming()).counts).toMatchObject({ waiting: 0, nothing_usable: 5 });
  });

  it('a bad message is recorded and does not block the box', async () => {
    db.exec("CREATE TRIGGER no_more BEFORE INSERT ON incoming_documents WHEN NEW.filename = 'kaputt.pdf' BEGIN SELECT RAISE(ABORT, 'cannot store'); END");
    inbox = [mail(1, [file(pdf('a')), file(pdf('b'), { filename: 'kaputt.pdf' })]), mail(2, [file(pdf('c'))])];
    expect((await poll().expect(200)).body).toMatchObject({ documents: 1, without_document: 1 });
    // All of it or none: the first file of the bad message is not there either.
    expect((await incoming()).documents.map((d) => d.sha256)).toEqual([sha256(pdf('c'))]);
    expect((await emptyMails())[0]!.left_out).toBe('Could not be taken over: cannot store');
    expect(acked).toEqual([{ uidvalidity: 99, uids: [1, 2] }]);
    // Recorded once, also when the mailbox did not hear of it.
    ackFails = true;
    inbox = [mail(1, [file(pdf('a')), file(pdf('b'), { filename: 'kaputt.pdf' })])];
    await poll().expect(502);
    expect(await emptyMails()).toHaveLength(1);
  });

  it('a crash between storing and acknowledging takes nothing twice', async () => {
    inbox = [mail(1, [file(pdf('a'))]), mail(2, [])];
    ackFails = true;
    await poll().expect(502);
    expect([count('incoming_mails'), count('incoming_documents')]).toEqual([2, 1]);
    // The server starts again on the same database.
    app = start({ mailbox: ps05, ...reading });
    ackFails = false;
    expect((await poll().expect(200)).body).toMatchObject({ messages: 2, documents: 0, without_document: 0, taken_before: 2 });
    expect([count('incoming_mails'), count('incoming_documents')]).toEqual([2, 1]);
    expect(acked).toEqual([{ uidvalidity: 99, uids: [1, 2] }]);
  });

  it('the same message delivered twice is taken once — but a second invoice under a reused Message-ID is not lost', async () => {
    const id = { message_id: 'rechnungsprogramm@lieferant.example' };
    inbox = [mail(1, [file(pdf('a'))], id), mail(2, [file(pdf('a'))], id), mail(3, [file(pdf('b'))], id)];
    expect((await poll().expect(200)).body).toMatchObject({ documents: 2, taken_before: 1 });
    expect((await incoming('waiting')).documents.map((d) => d.sha256)).toEqual([sha256(pdf('a')), sha256(pdf('b'))]);
    ackFails = true;
    inbox = [mail(3, [file(pdf('b'))], id)];
    await poll().expect(502);
    expect(count('incoming_documents')).toBe(2);
    // Nor is one whose file nobody can use, or that cannot be stored at all.
    ackFails = false;
    db.exec("CREATE TRIGGER no_more BEFORE INSERT ON incoming_documents BEGIN SELECT RAISE(ABORT, 'cannot store'); END");
    inbox = [mail(3, [file(pdf('b'))], id), mail(4, [file('PK', { filename: 'r.zip', content_type: 'application/zip' })], id), mail(5, [file(pdf('c'))], id)];
    expect((await poll().expect(200)).body).toMatchObject({ documents: 0, without_document: 2, taken_before: 1 });
    expect((await emptyMails()).map((m) => m.left_out)).toEqual(['Could not be taken over: cannot store', expect.stringMatching(/^r\.zip/)]);
  });

  it('runs by itself only once it is switched on, and a PS-05 that is away fails nothing', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const poller = app.locals.billMailbox as BillMailboxPoller;
    const stop = poller.start(1000);
    inbox = [mail(1, [file(pdf('a'))])];
    db.prepare("UPDATE bill_mailbox_settings SET settings = json_set(settings, '$.enabled', json('false'))").run();
    await vi.advanceTimersByTimeAsync(5000);
    expect(count('incoming_mails')).toBe(0);
    db.prepare("UPDATE bill_mailbox_settings SET settings = json_set(settings, '$.enabled', json('true'))").run();
    away = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await vi.advanceTimersByTimeAsync(1000);
    expect(poller.lastPoll()).toMatchObject({ ok: false, error: 'PS-05 is down' });
    expect(warn).toHaveBeenCalledOnce();
    // Not asked again before its time.
    away = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(count('incoming_mails')).toBe(0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(count('incoming_mails')).toBe(1);
    stop();
    warn.mockRestore();
  });
});

describe('the same document twice', () => {
  it('is shown as already received and does not wait — whichever way the first came', async () => {
    const creditor = await addCreditor();
    const upload = pdf('von Hand');
    const byHand = (await post('/api/bills', bill(creditor, { reference: 'R-9', document: { content_base64: upload.toString('base64'), filename: 'x.pdf' } })).expect(201)).body.id;
    inbox = [mail(1, [file(pdf('a'))]), mail(2, [file(pdf('a'), { filename: 'mahnung.pdf' })]), mail(3, [file(upload)])];
    await poll().expect(200);
    const [three, two, one] = (await incoming()).documents;
    expect([one!.state, two!.state, three!.state]).toEqual(['waiting', 'duplicate', 'duplicate']);
    expect(two!.earlier).toMatchObject({ id: one!.id, state: 'waiting' });
    expect(three!.on_bill).toBe(byHand);
    // A cancelled bill explains nothing away.
    await post(`/api/bills/${byHand}/cancel`).expect(200);
    expect((await incoming('waiting')).documents.map((d) => d.id)).toContain(three!.id);
  });

  it('waits again when it comes after the first was set aside, and says who did and why', async () => {
    freeze(Date.parse('2026-12-01T10:00:00Z'));
    inbox = [mail(1, [file(pdf('a'))]), mail(2, [file(pdf('a'))])];
    await poll().expect(200);
    vi.setSystemTime(Date.parse('2026-12-02T10:00:00Z'));
    await post('/api/bills/incoming/1/set-aside', { reason: 'schon bar bezahlt' }).expect(200);
    // The copy that was here before is settled with it.
    expect(await states()).toEqual([[1, 'set_aside'], [2, 'duplicate']]);
    vi.setSystemTime(Date.parse('2026-12-09T10:00:00Z'));
    inbox = [mail(3, [file(pdf('a'))])];
    await poll().expect(200);
    const [third] = (await incoming('waiting')).documents;
    expect(third).toMatchObject({ id: 3, earlier: { id: 2 } });
    // Entered, and the bill cancelled: it was not that, and the next copy waits.
    const saved = (await post('/api/bills', bill(await addCreditor(), { incoming_id: 3 })).expect(201)).body.id;
    inbox = [mail(4, [file(pdf('a'))])];
    await poll().expect(200);
    expect((await incoming('waiting')).total).toBe(0);
    await post(`/api/bills/${saved}/cancel`).expect(200);
    expect((await incoming('waiting')).documents.map((d) => d.id)).toEqual([4]);
  });
});

describe('a person decides', () => {
  beforeEach(async () => {
    inbox = [mail(1, [file(pdf('a'))])];
    await poll().expect(200);
  });

  it('opens it, checks what was read and saves: the bill has the original and the mail, the document is done', async () => {
    const creditor = await addCreditor();
    const { proposal } = (await post('/api/bills/incoming/1/read').expect(200)).body;
    expect(asked).toMatchObject([{ content_base64: pdf('a').toString('base64'), content_type: 'application/pdf', filename: 'rechnung.pdf' }]);
    expect(proposal).toMatchObject({ creditor: { id: creditor, matched_by: 'iban' }, reference: 'R-1', amount_cents: 1200 });
    expect(count('bills')).toBe(0);
    const saved = (await post('/api/bills', bill(creditor, { incoming_id: 1, read_from: proposal.read_from, document_sha256: proposal.document_sha256 })).expect(201)).body;
    expect(saved.documents).toMatchObject([{ filename: 'rechnung.pdf', sha256: sha256(pdf('a')), created_by: 'edit@firma.example' }]);
    expect(saved.incoming).toMatchObject({ id: 1, from_address: 'rechnung@lieferant.example', subject: 'Ihre Rechnung 1' });
    expect((await incoming('billed')).documents).toMatchObject([{ id: 1, bill_id: saved.id, bill_reference: 'R-1', decided_by: 'edit@firma.example', deleted_on: null }]);
    expect((await incoming('billed')).documents[0]!.decided_at).toMatch(/^\d{4}-/);
    // One copy of the bytes, the bill's — and the link still serves it.
    expect(db.prepare('SELECT content FROM incoming_documents').pluck().get()).toBeNull();
    const again = await get('/api/bills/incoming/1/file').buffer(true).parse((r, cb) => { const c: Buffer[] = []; r.on('data', (d: Buffer) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    expect((again.body as Buffer).equals(pdf('a'))).toBe(true);
    expect(again.headers['content-disposition']).toMatch(/^attachment/);
    // Once.
    expect((await post('/api/bills', bill(creditor, { reference: 'R-2', incoming_id: 1 })).expect(409)).body.error).toMatch(/became bill/);
    await post('/api/bills/incoming/1/set-aside', { reason: 'x' }).expect(409);
  });

  it('a bill that cannot be saved leaves the document waiting', async () => {
    const creditor = await addCreditor();
    await post('/api/bills', bill(creditor)).expect(201);
    await post('/api/bills', bill(creditor, { incoming_id: 1 })).expect(409);
    await post('/api/bills', bill(creditor, { reference: 'R-2', incoming_id: 1, document_sha256: 'a'.repeat(64) })).expect(422);
    await post('/api/bills', bill(creditor, { reference: 'R-2', incoming_id: 1, document: { content_base64: pdf('b').toString('base64'), filename: 'x.pdf' } })).expect(422);
    await post('/api/bills', bill(creditor, { reference: 'R-2', incoming_id: 99 })).expect(404);
    expect(await states()).toEqual([[1, 'waiting']]);
    expect(count('bills')).toBe(1);
  });

  it('the sender chooses neither creditor nor account: a known name with another IBAN is warned about, and nothing changes', async () => {
    const creditor = await addCreditor();
    readIban = OTHER_IBAN;
    const { proposal } = (await post('/api/bills/incoming/1/read').expect(200)).body;
    expect(proposal).toMatchObject({ creditor: { id: creditor, matched_by: 'name' }, new_creditor: null });
    expect(proposal.warnings[0]).toMatch(/confirm the change with the supplier/);
    await post('/api/bills', bill(creditor, { incoming_id: 1 })).expect(201);
    expect((await get(`/api/creditors/${creditor}`)).body.iban).toBe(SUPPLIER_IBAN);
    // What the reading is given names neither the sender nor the subject.
    expect(JSON.stringify(asked)).not.toMatch(/lieferant\.example|Ihre Rechnung/);
  });

  it('sets it aside with a reason, and can put it back; every step names the person', async () => {
    await post('/api/bills/incoming/1/set-aside', { reason: ' ' }).expect(422);
    expect((await post('/api/bills/incoming/1/set-aside', { reason: 'Werbung' }).expect(200)).body).toMatchObject({ state: 'set_aside', reason: 'Werbung', decided_by: 'edit@firma.example' });
    const creditor = await addCreditor();
    expect((await post('/api/bills', bill(creditor, { incoming_id: 1 })).expect(409)).body.error).toMatch(/set this document aside: Werbung/);
    expect((await post('/api/bills/incoming/1/reopen').expect(200)).body.state).toBe('waiting');
    await post('/api/bills/incoming/1/reopen').expect(409);
    await post('/api/bills', bill(creditor, { incoming_id: 1 })).expect(201);
    expect(db.prepare('SELECT decision, reason, actor FROM incoming_decisions ORDER BY id').all()).toEqual([
      { decision: 'set_aside', reason: 'Werbung', actor: 'edit@firma.example' },
      { decision: 'reopened', reason: null, actor: 'edit@firma.example' },
      { decision: 'billed', reason: null, actor: 'edit@firma.example' },
    ]);
    expect(() => db.exec("UPDATE incoming_decisions SET actor = 'x'")).toThrow(/append-only/);
    expect(() => db.exec('DELETE FROM incoming_decisions')).toThrow(/append-only/);
    expect(() => db.exec("UPDATE incoming_documents SET sha256 = 'x'")).toThrow(/append-only/);
  });

  it('without a reading service it is entered by hand, from the document itself', async () => {
    app = start({ mailbox: ps05 });
    await post('/api/bills/incoming/1/read').expect(501);
    expect((await get('/api/bills/incoming/1/file').expect(200)).headers['content-type']).toBe('application/pdf');
    expect((await post('/api/bills', bill(await addCreditor(), { incoming_id: 1 })).expect(201)).body.documents).toHaveLength(1);
  });

  it('a document that cannot be read says why and stays', async () => {
    app = start({ mailbox: ps05, readingConfigured: true, readInvoice: async () => { throw new OfferFetchError(422, 'A scan needs a vision model'); } });
    expect((await post('/api/bills/incoming/1/read').expect(422)).body.error).toBe('A scan needs a vision model');
    expect(await states()).toEqual([[1, 'waiting']]);
  });

  it('waits in the inbox of whoever may enter bills, and says when it will be deleted', () => {
    const today = new Date().toISOString().slice(0, 10);
    const inboxOf = (level: AccessLevel, day = today) => collectInbox(db, 'ada@firma.example', level, day).items.filter((i) => i.id === 'incoming-documents');
    expect(inboxOf('view')).toEqual([]);
    expect(inboxOf('edit')).toMatchObject([{ title: 'A supplier invoice waits to be entered', tone: 'warn', href: '/#bills' }]);
    const late = new Date(Date.now() + 170 * 86_400_000).toISOString().slice(0, 10);
    expect(inboxOf('edit', late)).toMatchObject([{ tone: 'bad', detail: expect.stringMatching(/^the oldest is deleted on /) }]);
  });

  it('is for those who may enter bills; the mailbox is the manager\'s', async () => {
    for (const path of ['/api/bills/incoming', '/api/bills/incoming-mails', '/api/bills/incoming/1/file']) await get(path, 'view').expect(403);
    for (const path of ['read', 'set-aside', 'reopen']) await post(`/api/bills/incoming/1/${path}`, { reason: 'x' }, 'view').expect(403);
    await get('/api/settings/bill-mailbox', 'edit').expect(403);
    await settings({ enabled: false }, 'edit').expect(403);
    await post('/api/settings/bill-mailbox/poll', {}, 'edit').expect(403);
    await post('/api/settings/bill-mailbox/test', {}, 'edit').expect(403);
  });
});

describe('retention', () => {
  const DAY = 86_400_000;
  it('deletes what became no bill when its time is up, and nothing of what did', async () => {
    const T = Date.parse('2026-01-01T10:00:00Z');
    freeze(T);
    inbox = [mail(1, [file(pdf('bill')), file(pdf('agb'))]), mail(2, [file(pdf('aside'))]), mail(3, [file(pdf('waiting'))]), mail(4, [])];
    await poll().expect(200);
    const creditor = await addCreditor();
    const saved = (await post('/api/bills', bill(creditor, { incoming_id: 1 })).expect(201)).body.id;
    vi.setSystemTime(T + 100 * DAY);
    await post('/api/bills/incoming/3/set-aside', { reason: 'Werbung' }).expect(200);
    expect((await incoming('set_aside')).documents[0]!.deleted_on).toBe('2026-10-08T10:00:00Z');

    const at = (days: number) => new Date(T + days * DAY).toISOString().replace('.000Z', 'Z');
    expect(pruneIncoming(db, 180, at(179))).toEqual({ documents: 0, mails: 0 });
    // The one that waits and the terms beside the bill; the mail without a file.
    expect(pruneIncoming(db, 180, at(180))).toEqual({ documents: 2, mails: 2 });
    // The one set aside counts from that day.
    expect(await states()).toEqual([[1, 'billed'], [3, 'set_aside']]);
    expect(pruneIncoming(db, 180, at(280))).toEqual({ documents: 1, mails: 1 });
    expect(pruneIncoming(db, 180, at(9999))).toEqual({ documents: 0, mails: 0 });
    expect([count('incoming_mails'), count('incoming_decisions'), count('bill_documents')]).toEqual([1, 1, 1]);
    expect((await get(`/api/bills/${saved}`)).body.incoming).toMatchObject({ id: 1 });
  });

  it('runs at the start, by the number of days set, with the mailbox switched off too', async () => {
    freeze(Date.parse('2026-01-01T10:00:00Z'));
    inbox = [mail(1, [file(pdf('a'))])];
    await poll().expect(200);
    await settings({ enabled: false, connection_id: null, retention_days: 40 }).expect(200);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.setSystemTime(Date.parse('2026-02-09T10:00:00Z'));
    startIncomingRetention(db)();
    expect(count('incoming_documents')).toBe(1);
    vi.setSystemTime(Date.parse('2026-02-10T10:00:00Z'));
    startIncomingRetention(db)();
    expect(count('incoming_documents')).toBe(0);
    log.mockRestore();
    // The message put back as unread in the mailbox is taken again.
    inbox = [mail(1, [file(pdf('a'))])];
    await settings({ enabled: true, connection_id: 7 }).expect(200);
    expect((await poll().expect(200)).body).toMatchObject({ documents: 1 });
  });
});

describe('the settings', () => {
  it('are off by default, validated, and say who changed them; a failed read is reported, not hidden', async () => {
    db.exec('DELETE FROM bill_mailbox_settings');
    expect((await get('/api/settings/bill-mailbox', 'manage').expect(200)).body).toMatchObject({ configured: true, enabled: false, connection_id: null, retention_days: 180, last_poll: null });
    await poll().expect(409);
    await settings({ enabled: true }).expect(422);
    await settings({ poll_seconds: 5 }).expect(422);
    await settings({ retention_days: 7 }).expect(422);
    await settings({ enabled: 'yes' }).expect(422);
    expect((await settings({ enabled: true, connection_id: 7 }).expect(200)).body).toMatchObject({ enabled: true, updated_by: 'manage@firma.example', connections: [{ id: 7, name: 'Rechnungen' }] });
    away = true;
    expect((await poll().expect(502)).body.error).toMatch(/PS-05 is down/);
    expect((await get('/api/settings/bill-mailbox', 'manage').expect(200)).body).toMatchObject({ connections: [], connections_error: 'PS-05 is down', last_poll: { ok: false, error: 'PS-05 is down' } });
    // Whoever enters bills sees that nothing new can have come.
    expect((await get('/api/bills/incoming').expect(200)).body.mailbox).toMatchObject({ enabled: true, last_poll: { ok: false } });
    away = false;
    expect((await post('/api/settings/bill-mailbox/test', {}, 'manage').expect(200)).body).toMatchObject({ mailbox: 'INBOX' });
  });

  it('standalone there is no mailbox, and it says why', async () => {
    app = start({});
    expect((await get('/api/settings/bill-mailbox', 'manage').expect(200)).body).toMatchObject({ configured: false, connections: [] });
    expect((await poll().expect(501)).body.error).toMatch(/INTEGRATION_URL/);
    expect((await get('/api/bills/incoming').expect(200)).body).toMatchObject({ documents: [], mailbox: { enabled: false } });
  });

  it('the mailbox is read with the service token, and only with one', async () => {
    const calls: string[] = [];
    const server = createServer((req, res) => {
      calls.push(`${req.method} ${req.url} ${String(req.headers['x-service-token'])}`);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ connections: [{ id: 3, name: 'Post', external_account: 'a@firma.example', status: 'connected' }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const integrationUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect(buildPlatform({ integrationUrl }).mailbox).toBeUndefined();
      const { mailbox } = buildPlatform({ integrationUrl, serviceToken: 'tok' });
      expect(await mailbox!.connections()).toEqual([{ id: 3, name: 'Post', account: 'a@firma.example', status: 'connected' }]);
      expect(calls).toEqual(['GET /api/connections?provider=imap tok']);
    } finally {
      server.close();
    }
  });
});
