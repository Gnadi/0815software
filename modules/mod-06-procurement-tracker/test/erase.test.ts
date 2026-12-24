import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { eraseSupplierContact } from '../server/erase.js';
import { linkMissing } from '../server/party-backfill.js';
import { buildPlatform, noopPlatform, type PartyInfo, type PlatformHooks } from '../server/platform.js';
import { supplierResolver } from '../server/supplier-link.js';
import type { PoDetail, RfqDetail } from '../shared/types.js';

/** Erasing the person behind a supplier (server/erase.ts), against what the law keeps. */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false };
let db: Database.Database;
let app: Express;
let audits: unknown[];
let master: 'held' | 'none' | 'unknown';
const send = (method: 'get' | 'post' | 'put', path: string, values?: object, access: AccessLevel = 'manage', who = 'mia') =>
  request(app)[method](path).set('Cookie', `${COOKIE_NAME}=${openSessions(db, auth).create(who, access)}`).send(values);
const platform: PlatformHooks = { ...noopPlatform, partiesConfigured: true, partyContact: async () => master, audit: async (e) => void audits.push(e) };

/** Every text column that can name a person, by supplier 1. */
const texts = () => ({
  supplier: db.prepare('SELECT name, contact, email, notes FROM suppliers WHERE id = 1').get(),
  orders: db.prepare('SELECT note FROM purchase_orders WHERE supplier_id = 1 ORDER BY id').pluck().all(),
  receipts: db.prepare('SELECT note FROM goods_receipts ORDER BY id').pluck().all(),
  approvals: db.prepare('SELECT note FROM approvals ORDER BY id').pluck().all(),
  quotes: db.prepare('SELECT note FROM quotes WHERE supplier_id = 1 ORDER BY id').pluck().all(),
});

async function supplier(name: string): Promise<number> {
  return (await send('post', '/api/suppliers', { name, contact: 'Anna Huber', email: 'anna@example.test', notes: 'Anna: mornings only' }).expect(201)).body.id;
}

/** An RFQ both suppliers quoted on, with a remark each. */
async function rfq(): Promise<number> {
  const { id, lines } = (await send('post', '/api/rfqs', { title: 'Paper', lines: [{ description: 'Paper', quantity: 10, unit: 'pc' }] }).expect(201)).body as RfqDetail;
  for (const s of [1, 2]) {
    await send('post', `/api/rfqs/${id}/invitations`, { supplier_id: s }).expect(201);
    await send('put', `/api/rfqs/${id}/quotes/${s}`, { note: 'Anna Huber by phone', prices: [{ rfq_line_id: lines[0]!.id, unit_price_cents: 7000 }] }).expect(200);
  }
  return id;
}

/** Ordered from supplier 1 out of an RFQ, received with a correction, closed. */
async function closedOrder(): Promise<string> {
  const { po } = (await send('post', `/api/rfqs/${await rfq()}/award`, { supplier_id: 1 }).expect(200)).body as { po: PoDetail };
  await send('post', `/api/pos/${po.id}/submit`, {}).expect(200);
  await send('post', `/api/pos/${po.id}/approvals`, { tier: 1, note: 'Anna Huber agreed' }, 'manage', 'lee').expect(201);
  await send('post', `/api/pos/${po.id}/mark-ordered`, {}).expect(200);
  await send('post', `/api/pos/${po.id}/receipts`, { note: 'left with Anna', lines: [{ po_line_id: po.lines[0]!.id, quantity: 10 }] }).expect(201);
  await send('post', `/api/pos/${po.id}/close`, {}).expect(200);
  return po.number;
}

beforeEach(async () => {
  db = openDb(':memory:');
  audits = [];
  master = 'none';
  app = createApp({ db, auth, platform });
  await supplier('Huber GmbH');
  await supplier('Lang KG');
});

describe('erasing a supplier’s contact', () => {
  it('is a manager’s', async () => {
    await send('get', '/api/suppliers/1/erasure', undefined, 'edit').expect(403);
    await send('post', '/api/suppliers/1/erase-contact', {}, 'edit').expect(403);
    await send('post', '/api/suppliers/99/erase-contact', {}).expect(404);
  });

  it('first says what goes and what stays, and changes nothing', async () => {
    const number = await closedOrder();
    const before = texts();
    const { body } = await send('get', '/api/suppliers/1/erasure').expect(200);
    expect(body).toMatchObject({ fields: ['contact', 'email', 'notes'], erased: [], kept: [{ ref: number, until: expect.stringMatching(/-12-31$/) }] });
    expect(texts()).toEqual(before);
  });

  it('takes the master data at once, also while an order runs; the order keeps its text', async () => {
    await send('post', '/api/pos', { supplier_id: 1, note: 'Call Anna', lines: [{ description: 'Pen', quantity: 1, unit: 'pc', unit_price_cents: 100 }] }).expect(201);
    audits = [];
    const { body } = await send('post', '/api/suppliers/1/erase-contact', {}).expect(200);
    expect(body.kept).toEqual([{ ref: expect.stringMatching(/^PO-/), until: null }]);
    expect(texts()).toMatchObject({ supplier: { name: 'Huber GmbH', contact: null, email: null, notes: null }, orders: ['Call Anna'] });
    expect(db.prepare('SELECT contact FROM suppliers WHERE id = 2').pluck().get()).toBe('Anna Huber');
    expect(audits).toEqual([{ actor: 'mia', action: 'supplier.contact_erased', resource: 'supplier:1', metadata: { fields: ['contact', 'email', 'notes'], documents: [] } }]);
    expect((await send('post', '/api/suppliers/1/erase-contact', {}).expect(200)).body).toMatchObject({ fields: [], erased: [] });
  });

  it('takes the text off an order, its receipts, approvals and quote when the law lets go of it, not a day before', async () => {
    const number = await closedOrder();
    db.prepare("UPDATE purchase_orders SET closed_at = '2010-06-01T00:00:00Z'").run();
    const before = texts();
    expect(eraseSupplierContact(db, 1, { today: '2020-12-31', dryRun: false }).kept).toEqual([{ ref: number, until: '2020-12-31' }]);
    expect({ ...texts(), supplier: null }).toEqual({ ...before, supplier: null });
    expect(eraseSupplierContact(db, 1, { today: '2021-01-01', dryRun: false })).toMatchObject({ erased: [number], kept: [] });
    expect(texts()).toMatchObject({ orders: ['(erased)'], receipts: ['(erased)'], approvals: ['(erased)'], quotes: ['(erased)'] });
    expect(JSON.stringify(texts())).not.toContain('Anna');
    // The other supplier's quote on the same RFQ is somebody else's.
    expect(db.prepare('SELECT note FROM quotes WHERE supplier_id = 2').pluck().get()).toBe('Anna Huber by phone');
    expect(eraseSupplierContact(db, 1, { today: '2021-01-01', dryRun: false })).toMatchObject({ erased: [], kept: [] });
  });

  it('takes the text off a quote that won nothing, once that is decided', async () => {
    const id = await rfq();
    expect((await send('get', '/api/suppliers/2/erasure').expect(200)).body.kept).toEqual([{ ref: `quote on RFQ #${id}`, until: null }]);
    await send('post', `/api/rfqs/${id}/award`, { supplier_id: 1 }).expect(200);
    expect((await send('post', '/api/suppliers/2/erase-contact', {}).expect(200)).body).toMatchObject({ erased: [`quote on RFQ #${id}`], kept: [] });
    expect(db.prepare('SELECT supplier_id, note FROM quotes ORDER BY supplier_id').raw().all()).toEqual([[1, 'Anna Huber by phone'], [2, '(erased)']]);
  });

  it('may only blank a history, never rewrite it', async () => {
    await closedOrder();
    expect(() => db.exec("UPDATE goods_receipts SET note = 'fine'")).toThrow('append-only');
    expect(() => db.exec("UPDATE approvals SET note = 'fine'")).toThrow('append-only');
    expect(() => db.exec("UPDATE approvals SET approver = '(erased)'")).toThrow('append-only');
  });
});

describe('PS-11 and an erased contact', () => {
  it('is said to hold one still, or not to have answered', async () => {
    db.prepare('UPDATE suppliers SET party_id = 70 WHERE id = 1').run();
    const said = async () => ((await send('get', '/api/suppliers/1/erasure').expect(200)).body.not_reached as string[]).join();
    expect(await said()).not.toContain('PS-11');
    master = 'held';
    expect(await said()).toContain('PS-11 holds a contact for this supplier too (party 70)');
    master = 'unknown';
    expect(await said()).toContain('PS-11 could not say');
    app = createApp({ db, auth });
    expect(await said()).not.toContain('PS-11');
  });

  it('is asked by party, and an outage is no answer', async () => {
    const answers = [{ contact_person: null, email: 'a@example.test' }, { contact_person: null, email: null }];
    vi.stubGlobal('fetch', async () => {
      const party = answers.shift();
      if (!party) throw new Error('down');
      return { ok: true, status: 200, text: async () => JSON.stringify({ party, refs: [] }) };
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const ps11 = buildPlatform({ customersUrl: 'http://ps11' });
      expect(await ps11.partyContact(70)).toBe('held');
      expect(await ps11.partyContact(70)).toBe('none');
      expect(await ps11.partyContact(70)).toBe('unknown');
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it('a contact erased while the links are made good is not sent any more', async () => {
    const sent: PartyInfo[] = [];
    const resolve = supplierResolver(db, {
      async resolveParty(info) {
        sent.push(info);
        eraseSupplierContact(db, 2, { today: '2026-01-01', dryRun: false });
        return 100 + info.localId;
      },
    });
    expect(await linkMissing(db, 'suppliers', resolve)).toBe(2);
    expect(sent[1]).toEqual({ name: 'Lang KG', contactPerson: null, email: null, localId: 2 });
  });
});
