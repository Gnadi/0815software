import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { BANK_CHANGE_HOLD_DAYS, bankChangeHold, createPaymentRun } from '../server/bills.js';
import { addDays, todayIso } from '../server/invoices.js';
import { noopPlatform, type CreditorChangedInfo } from '../server/platform.js';
import type { SellerConfig } from '../server/config.js';
import type { CreditorHistoryEntry, CreditorRow } from '../shared/types.js';

/**
 * A creditor's bank account: who changed it, and that a second person looked.
 *
 * "We have new bank details, please pay into…" is the classic payment
 * redirection, and it works from inside as well as from outside. These cases
 * pin the three defences: only `manage` may repoint an IBAN, every change is
 * on an append-only history with the person who made it, and a creditor whose
 * account changed is not paid until someone ELSE confirms it — or the hold
 * runs out.
 */

const auth: AuthConfig = { username: 'admin', password: 'test-password', secret: 'test-secret', ttlHours: 1, secureCookie: false };
const seller: SellerConfig = {
  name: '0815software GmbH',
  addressLines: ['Beispielgasse 8/15', '1010 Wien', 'Austria'],
  vatId: 'ATU00000000',
  iban: 'AT61 1904 3002 3457 3201',
  bic: 'GIBAATWWXXX',
};

const OLD_IBAN = 'AT962011182202120077';
const NEW_IBAN = 'DE89370400440532013000';

const as = (actor: string, access: AccessLevel): string => `${COOKIE_NAME}=${openSessions(db, auth).create(actor, access)}`;
let EDITOR = '';
let MANAGER = '';
let SECOND = '';

let db: Database.Database;
let app: Express;
let audited: CreditorChangedInfo[];

beforeEach(() => {
  db = openDb(':memory:');
  audited = [];
  app = createApp({
    db,
    auth,
    seller,
    platform: {
      ...noopPlatform,
      async creditorChanged(info) {
        audited.push(info);
      },
    },
  });
  EDITOR = as('eve@example', 'edit');
  MANAGER = as('mia@example', 'manage');
  SECOND = as('sam@example', 'manage');
});

async function addCreditor(cookie = EDITOR): Promise<CreditorRow> {
  const res = await request(app)
    .post('/api/creditors')
    .set('Cookie', cookie)
    .send({ name: 'Stadtwerke Wien Energie GmbH', iban: OLD_IBAN, bic: 'GIBAATWWXXX' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as CreditorRow;
}

async function addBill(creditorId: number): Promise<number> {
  const res = await request(app)
    .post('/api/bills')
    .set('Cookie', EDITOR)
    .send({ creditor_id: creditorId, reference: 'SW-1', amount_cents: 100_00, due_date: '2026-06-16' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body as { id: number }).id;
}

const history = async (id: number): Promise<CreditorHistoryEntry[]> =>
  ((await request(app).get(`/api/creditors/${id}/history`).set('Cookie', as('vic@example', 'view')).expect(200)).body as {
    history: CreditorHistoryEntry[];
  }).history;

const repoint = (id: number, cookie: string, iban = NEW_IBAN, bic = 'COBADEFFXXX') =>
  request(app).put(`/api/creditors/${id}/bank-account`).set('Cookie', cookie).send({ iban, bic });

describe('who may repoint an IBAN', () => {
  it('refuses an edit-level person on the bank-account route, and changes nothing', async () => {
    const creditor = await addCreditor();
    const res = await repoint(creditor.id, EDITOR);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ required: 'manage', access: 'edit' });
    expect((await request(app).get(`/api/creditors/${creditor.id}`).set('Cookie', EDITOR)).body.iban).toBe(OLD_IBAN);
  });

  it('refuses an IBAN or BIC change smuggled through the ordinary edit', async () => {
    const creditor = await addCreditor();
    const res = await request(app)
      .put(`/api/creditors/${creditor.id}`)
      .set('Cookie', EDITOR)
      .send({ name: 'Wien Energie', iban: NEW_IBAN });
    expect(res.status).toBe(422);
    expect(res.body.details).toEqual([expect.objectContaining({ field: 'iban' })]);
    const bic = await request(app)
      .put(`/api/creditors/${creditor.id}`)
      .set('Cookie', EDITOR)
      .send({ name: 'Wien Energie', bic: 'COBADEFFXXX' });
    expect(bic.status).toBe(422);
    expect((await request(app).get(`/api/creditors/${creditor.id}`).set('Cookie', EDITOR)).body).toMatchObject({
      name: 'Stadtwerke Wien Energie GmbH',
      iban: OLD_IBAN,
      bic: 'GIBAATWWXXX',
    });
  });

  it('lets the ordinary edit send the account back unchanged, in any spelling', async () => {
    const creditor = await addCreditor();
    const res = await request(app)
      .put(`/api/creditors/${creditor.id}`)
      .set('Cookie', EDITOR)
      .send({ name: 'Wien Energie', iban: 'at96 2011 1822 0212 0077', bic: 'GIBAATWWXXX', note: 'monthly' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ name: 'Wien Energie', iban: OLD_IBAN, note: 'monthly', bank_hold: null });
  });

  it('lets manage repoint it', async () => {
    const creditor = await addCreditor();
    const res = await repoint(creditor.id, MANAGER);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ iban: NEW_IBAN, bic: 'COBADEFFXXX' });
  });
});

describe('the history', () => {
  it('records every field with its old value, its new value and the person, newest first', async () => {
    const creditor = await addCreditor();
    await request(app).put(`/api/creditors/${creditor.id}`).set('Cookie', EDITOR).send({ name: 'Wien Energie' }).expect(200);
    await repoint(creditor.id, MANAGER).expect(200);

    const rows = await history(creditor.id);
    expect(rows.map((r) => [r.event, r.field, r.old_value, r.new_value, r.actor])).toEqual([
      ['changed', 'bic', 'GIBAATWWXXX', 'COBADEFFXXX', 'mia@example'],
      ['changed', 'iban', OLD_IBAN, NEW_IBAN, 'mia@example'],
      ['changed', 'name', 'Stadtwerke Wien Energie GmbH', 'Wien Energie', 'eve@example'],
      ['created', 'bic', null, 'GIBAATWWXXX', 'eve@example'],
      ['created', 'iban', null, OLD_IBAN, 'eve@example'],
      ['created', 'name', null, 'Stadtwerke Wien Energie GmbH', 'eve@example'],
    ]);
  });

  it('writes nothing for a change that changes nothing', async () => {
    const creditor = await addCreditor();
    await repoint(creditor.id, MANAGER, 'at96 2011 1822 0212 0077', 'GIBAATWWXXX').expect(200);
    expect(await history(creditor.id)).toHaveLength(3);
    expect(bankChangeHold(db, creditor.id)).toBeNull();
  });

  it('is append-only, and outlives the creditor', async () => {
    const creditor = await addCreditor();
    expect(() => db.prepare("UPDATE creditor_history SET actor = 'someone else'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM creditor_history').run()).toThrow(/append-only/);

    await request(app).delete(`/api/creditors/${creditor.id}`).set('Cookie', EDITOR).expect(200);
    const left = db.prepare('SELECT event, actor FROM creditor_history WHERE creditor_id = ? ORDER BY id DESC').all(creditor.id);
    expect(left[0]).toEqual({ event: 'deleted', actor: 'eve@example' });
    expect(left).toHaveLength(4);
  });

  it('puts each change on the audit trail with the person and the fields, never the account', async () => {
    const creditor = await addCreditor();
    await repoint(creditor.id, MANAGER).expect(200);
    await request(app).post(`/api/creditors/${creditor.id}/bank-account/confirm`).set('Cookie', SECOND).expect(200);
    expect(audited).toEqual([
      { actor: 'eve@example', creditorId: creditor.id, action: 'created', fields: ['name', 'iban', 'bic'] },
      { actor: 'mia@example', creditorId: creditor.id, action: 'bank_account_changed', fields: ['iban', 'bic'] },
      { actor: 'sam@example', creditorId: creditor.id, action: 'bank_account_confirmed', fields: ['iban'] },
    ]);
    expect(JSON.stringify(audited)).not.toContain(NEW_IBAN);
  });
});

describe('a changed account is not paid until a second person confirms it', () => {
  const run = (billIds: number[]) =>
    request(app).post('/api/payment-runs').set('Cookie', MANAGER).send({ bill_ids: billIds });

  it('keeps a new creditor payable — there was no account before to redirect from', async () => {
    const creditor = await addCreditor();
    const bill = await addBill(creditor.id);
    expect((await run([bill])).status).toBe(201);
  });

  it('refuses a run with a bill of a creditor whose IBAN just changed, and says why', async () => {
    const creditor = await addCreditor();
    const bill = await addBill(creditor.id);
    await repoint(creditor.id, MANAGER).expect(200);

    const listed = (await request(app).get('/api/creditors').set('Cookie', EDITOR)).body.creditors[0] as CreditorRow;
    expect(listed.bank_hold).toMatchObject({
      changed_by: 'mia@example',
      held_until: addDays(listed.bank_hold!.changed_at.slice(0, 10), BANK_CHANGE_HOLD_DAYS),
    });

    const refused = await run([bill]);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('not yet confirmed');
    expect(refused.body.error).toContain('mia@example');
    expect((db.prepare('SELECT COUNT(*) AS n FROM payment_runs').get() as { n: number }).n).toBe(0);
  });

  it('does not let the person who changed it confirm it', async () => {
    const creditor = await addCreditor();
    await repoint(creditor.id, MANAGER).expect(200);
    const self = await request(app).post(`/api/creditors/${creditor.id}/bank-account/confirm`).set('Cookie', MANAGER);
    expect(self.status).toBe(409);
    expect(bankChangeHold(db, creditor.id)).not.toBeNull();
  });

  it('needs manage to confirm', async () => {
    const creditor = await addCreditor();
    await repoint(creditor.id, MANAGER).expect(200);
    await request(app).post(`/api/creditors/${creditor.id}/bank-account/confirm`).set('Cookie', EDITOR).expect(403);
  });

  it('pays once a second person has confirmed', async () => {
    const creditor = await addCreditor();
    const bill = await addBill(creditor.id);
    await repoint(creditor.id, MANAGER).expect(200);
    const ok = await request(app).post(`/api/creditors/${creditor.id}/bank-account/confirm`).set('Cookie', SECOND);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.bank_hold).toBeNull();
    const paid = await run([bill]);
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(paid.body.items[0].creditor_iban).toBe(NEW_IBAN);
  });

  it('holds again after a further change, whatever was confirmed before', async () => {
    const creditor = await addCreditor();
    await repoint(creditor.id, MANAGER).expect(200);
    await request(app).post(`/api/creditors/${creditor.id}/bank-account/confirm`).set('Cookie', SECOND).expect(200);
    await repoint(creditor.id, SECOND, 'AT611904300234573201').expect(200);
    expect(bankChangeHold(db, creditor.id)).toMatchObject({ changed_by: 'sam@example' });
    await request(app).post(`/api/creditors/${creditor.id}/bank-account/confirm`).set('Cookie', MANAGER).expect(200);
    expect(bankChangeHold(db, creditor.id)).toBeNull();
  });

  it('refuses to confirm when there is nothing to confirm', async () => {
    const creditor = await addCreditor();
    await request(app).post(`/api/creditors/${creditor.id}/bank-account/confirm`).set('Cookie', SECOND).expect(409);
  });

  it('lifts on its own once the hold has run out', async () => {
    const creditor = await addCreditor();
    const bill = await addBill(creditor.id);
    await repoint(creditor.id, MANAGER).expect(200);
    const hold = bankChangeHold(db, creditor.id)!;
    const dayBefore = addDays(hold.held_until, -1);
    expect(bankChangeHold(db, creditor.id, dayBefore)).not.toBeNull();
    expect(() => createPaymentRun(db, seller, { billIds: [bill], today: dayBefore })).toThrow(/not yet confirmed/);
    expect(bankChangeHold(db, creditor.id, hold.held_until)).toBeNull();
    expect(createPaymentRun(db, seller, { billIds: [bill], today: hold.held_until })).toBeGreaterThan(0);
    expect(hold.held_until > todayIso()).toBe(true);
  });
});
