import { beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import request from 'supertest';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import type { AccessLevel } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import type { BillRow } from '../shared/types.js';

/** The supplier's invoice as it arrived, kept with the bill (server/bill-documents.ts). */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false };
const seller = { name: 'Muster GmbH', addressLines: ['Weg 1'], vatId: 'ATU12345678', iban: 'AT611904300234573201', bic: 'BKAUATWW' };
const xml = Buffer.from('<?xml version="1.0"?>\r\n<Invoice>Lieferung für Mai</Invoice>\n');
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let db: Database.Database;
let app: Express;
let creditor: number;

const as = (access: AccessLevel) => `${COOKIE_NAME}=${openSessions(db, auth).create(`${access}@example`, access)}`;
const post = (url: string, body: object, access: AccessLevel = 'edit') => request(app).post(url).set('Cookie', as(access)).send(body);
const upload = (content: Buffer, filename = 'Rechnung – Mai.xml') => ({ content_base64: content.toString('base64'), filename });
const bill = (extra: object = {}) => ({ creditor_id: creditor, reference: `R-${Math.random()}`, amount_cents: 1000, due_date: '2026-12-31', ...extra });

beforeEach(async () => {
  db = openDb(':memory:');
  app = createApp({ db, auth, seller });
  creditor = (await post('/api/creditors', { name: 'Lieferant', iban: 'AT962011182202120077' }, 'manage').expect(201)).body.id;
});

describe('the original of a bill', () => {
  it('is kept byte for byte and comes back as it arrived', async () => {
    const saved = (await post('/api/bills', bill({ document: upload(xml) })).expect(201)).body as BillRow & { document_sha256: string };
    expect(saved.documents).toMatchObject([{ filename: 'Rechnung – Mai.xml', content_type: 'application/xml', sha256: sha256(xml), size: xml.length, created_by: 'edit@example' }]);
    expect(saved.document_sha256).toBe(sha256(xml));
    const file = await request(app).get(`/api/bills/${saved.id}/documents/${saved.documents[0]!.id}`).set('Cookie', as('view')).buffer(true)
      .parse((r, cb) => { const c: Buffer[] = []; r.on('data', (d: Buffer) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    expect((file.body as Buffer).equals(xml)).toBe(true);
    expect(file.headers['content-disposition']).toMatch(/^attachment; filename="Rechnung _ Mai.xml"; filename\*=UTF-8''Rechnung%20%E2%80%93%20Mai.xml$/);
    // The list carries what it is, never the bytes.
    const list = (await request(app).get('/api/bills').set('Cookie', as('view')).expect(200)).body.bills[0].documents[0];
    expect(list).not.toHaveProperty('content');
  });

  it('is the file the figures were read from, or nothing is saved', async () => {
    const refused = await post('/api/bills', bill({ read_from: 'text', document_sha256: sha256(Buffer.from('another')), document: upload(xml) }));
    expect(refused.status).toBe(422);
    expect(db.prepare('SELECT COUNT(*) FROM bills').pluck().get()).toBe(0);
  });

  it('can be added later, once, whatever state the bill is in', async () => {
    const saved = (await post('/api/bills', bill()).expect(201)).body as BillRow;
    expect(saved.documents).toEqual([]);
    await post(`/api/bills/${saved.id}/cancel`, {}).expect(200);
    await post(`/api/bills/${saved.id}/documents`, upload(xml), 'view').expect(403);
    await post(`/api/bills/${saved.id}/documents`, upload(xml)).expect(201);
    const again = await post(`/api/bills/${saved.id}/documents`, upload(xml, 'again.xml')).expect(201);
    expect(again.body.documents).toHaveLength(1);
    await post('/api/bills/999/documents', upload(xml)).expect(404);
  });

  it('cannot be changed or deleted, nor the bill deleted from under it', async () => {
    const saved = (await post('/api/bills', bill({ document: upload(xml) })).expect(201)).body as BillRow;
    expect(() => db.exec("UPDATE bill_documents SET filename = 'x'")).toThrow(/immutable/);
    expect(() => db.exec('DELETE FROM bill_documents')).toThrow(/immutable/);
    await request(app).delete(`/api/bills/${saved.id}`).set('Cookie', as('edit')).expect(409);
    await post(`/api/bills/${saved.id}/cancel`, {}).expect(200);
    db.exec("DROP TRIGGER bill_documents_no_update; UPDATE bill_documents SET content = x'00'");
    const damaged = await request(app).get(`/api/bills/${saved.id}/documents/${saved.documents[0]!.id}`).set('Cookie', as('view'));
    expect(damaged.status).toBe(500);
  });

  it('takes documents, by what they are and up to 10 MB', async () => {
    const add = async (content: Buffer) => (await post('/api/bills', bill({ document: upload(content) }))).status;
    expect(await add(Buffer.from('MZ\0\0program'))).toBe(422);
    expect(await add(Buffer.alloc(0))).toBe(422);
    expect(await add(Buffer.alloc(10 * 1024 * 1024 + 1, 0x20))).toBe(422);
    const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(6 * 1024 * 1024)]);
    expect(await add(big)).toBe(201);
    expect((await post('/api/bills', bill({ document: { content_base64: 'nicht base64!' } }))).status).toBe(422);
    expect(db.prepare('SELECT content_type FROM bill_documents').pluck().all()).toEqual(['application/pdf']);
  });

  it('is not parsed for somebody without a session', async () => {
    await request(app).post('/api/bills').send(bill({ document: upload(Buffer.alloc(2 * 1024 * 1024, 0x20)) })).expect(401);
  });
});
