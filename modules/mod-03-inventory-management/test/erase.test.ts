import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { createApp } from '../server/app.js';
import { COOKIE_NAME, openSessions, type AuthConfig } from '../server/auth.js';
import { openDb } from '../server/db.js';
import { eraseSupplierContact } from '../server/erase.js';
import { noopPlatform } from '../server/platform.js';

/** Erasing the person behind a supplier (server/erase.ts), against what the law keeps. */

const auth: AuthConfig = { username: 'admin', password: 'pw', secret: 's', ttlHours: 1, secureCookie: false };
let db: Database.Database;
let app: Express;
let audits: unknown[];
const send = (method: 'get' | 'post' | 'put', path: string, values?: object, access: AccessLevel = 'manage') =>
  request(app)[method](path).set('Cookie', `${COOKIE_NAME}=${openSessions(db, auth).create('mia', access)}`).send(values);
const suppliers = () => db.prepare('SELECT name, email FROM suppliers ORDER BY id').all();

beforeEach(async () => {
  db = openDb(':memory:');
  audits = [];
  app = createApp({ db, auth, platform: { ...noopPlatform, audit: async (e) => void audits.push(e) } });
  await send('post', '/api/suppliers', { name: 'Huber GmbH', email: 'anna.huber@example.test' }).expect(201);
  await send('post', '/api/suppliers', { name: 'Lang KG', email: 'bo@example.test' }).expect(201);
  const order = db.prepare("INSERT INTO purchase_orders (po_number, supplier_id, status, created_at, closed_at, closed_by, close_reason) VALUES (?, ?, 'ordered', '2010-01-01', ?, 'mia', ?)");
  order.run('PO-OLD', 1, '2010-06-01T00:00:00Z', 'Anna Huber called it off');
  order.run('PO-NEW', 1, '2099-06-01T00:00:00Z', 'Anna Huber again');
  order.run('PO-OTHER', 2, '2010-06-01T00:00:00Z', 'Bo said so');
  db.prepare("INSERT INTO purchase_orders (po_number, supplier_id, status, created_at) VALUES ('PO-RUNNING', 1, 'ordered', '2026-01-01')").run();
});

const REPORT = { fields: ['email'], erased: ['PO-OLD'], kept: [{ ref: 'PO-NEW', until: '2109-12-31' }], not_reached: [expect.stringContaining('MOD-06')] };

describe('erasing a supplier’s contact', () => {
  it('is a manager’s', async () => {
    await send('get', '/api/suppliers/1/erasure', undefined, 'edit').expect(403);
    await send('post', '/api/suppliers/1/erase-contact', {}, 'edit').expect(403);
    await send('post', '/api/suppliers/99/erase-contact', {}).expect(404);
  });

  it('first says what goes and what stays, and changes nothing', async () => {
    const reasons = () => db.prepare('SELECT close_reason FROM purchase_orders').pluck().all();
    const before = [suppliers(), reasons()];
    expect((await send('get', '/api/suppliers/1/erasure').expect(200)).body).toEqual(REPORT);
    expect([suppliers(), reasons()]).toEqual(before);
  });

  it('takes the address at once, the reason on an order when the law lets go of it, and nobody else’s', async () => {
    audits = [];
    expect((await send('post', '/api/suppliers/1/erase-contact', {}).expect(200)).body).toEqual(REPORT);
    expect(suppliers()).toEqual([{ name: 'Huber GmbH', email: null }, { name: 'Lang KG', email: 'bo@example.test' }]);
    expect(db.prepare('SELECT po_number, close_reason FROM purchase_orders ORDER BY id').raw().all()).toEqual([
      ['PO-OLD', '(erased)'],
      ['PO-NEW', 'Anna Huber again'],
      ['PO-OTHER', 'Bo said so'],
      ['PO-RUNNING', null],
    ]);
    expect(audits).toEqual([{ actor: 'mia', action: 'supplier.contact_erased', resource: 'supplier:1', metadata: { fields: ['email'], documents: ['PO-OLD'] } }]);
    expect((await send('post', '/api/suppliers/1/erase-contact', {}).expect(200)).body).toMatchObject({ fields: [], erased: [] });
  });

  it('keeps the reason through the last day of the tenth year', () => {
    const at = (today: string) => eraseSupplierContact(db, 1, { today, dryRun: true }).erased;
    expect(at('2020-12-31')).toEqual([]);
    expect(at('2021-01-01')).toEqual(['PO-OLD']);
  });

  it('leaves no address on the audit trail, which could not forget it', async () => {
    await send('put', '/api/suppliers/1', { name: 'Huber GmbH', email: 'anna@example.test' }).expect(200);
    expect(audits).toHaveLength(3);
    expect(JSON.stringify(audits)).not.toContain('@');
    expect(audits[2]).toMatchObject({ action: 'supplier.updated', after: { id: 1, name: 'Huber GmbH' } });
  });
});
