import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { importData, ImportError } from '../server/import.js';
import { manage } from '../server/manage.js';
import type { AuditInfo } from '../server/platform.js';

let dir: string;
let docs: string;
let db: Database.Database;
let audited: AuditInfo[];
const session = { secret: 'test-secret', ttlHours: 1, secureCookie: false };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mod01-import-'));
  docs = join(dir, 'documents');
  db = openDb(':memory:');
  audited = [];
  writeFileSync(join(dir, 'rg.pdf'), '%PDF-1 first');
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const file = () => ({
  customers: [
    { email: 'Anna@Berger.example', name: 'Anna Berger', company: 'Berger GmbH' },
    { email: 'lukas@steiner.example', name: 'Lukas Steiner', company: 'Steiner KG' },
  ],
  orders: [
    {
      order_no: 'SO-1',
      customer: 'anna@berger.example',
      items: [
        { sku: 'HW-1', description: 'Printer', quantity: 2, unit_price_cents: 12990 },
        { sku: 'RAB', description: 'Discount', quantity: 1, unit_price_cents: -980 },
      ],
      // Out of order on purpose: the latest one counts, not the last in the file.
      events: [
        { status: 'shipped', at: '2026-03-03T14:00:00+01:00', note: 'DHL 1' },
        { status: 'placed', at: '2026-03-01T09:30:00Z' },
      ],
    },
  ],
  documents: [{ customer: 'anna@berger.example', order_no: 'SO-1', doc_type: 'invoice', title: 'Invoice 42', file: 'rg.pdf', created_at: '2026-03-03' }],
});
const run = (raw: unknown) => importData(db, docs, raw, dir);
const problems = (raw: unknown): string[] => {
  try {
    run(raw);
  } catch (err) {
    if (err instanceof ImportError) return err.problems;
    throw err;
  }
  return [];
};
const count = (table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const command = (...argv: string[]) =>
  manage(argv, {
    db,
    documentsDir: docs,
    platform: {
      async audit(info) {
        audited.push(info);
      },
    },
  });
const app = () => createApp({ db, session, documentsDir: docs });
const login = (email: string, password: string) => request(app()).post('/api/login').send({ email, password });

describe('import', () => {
  it('is what the customer then sees, and nobody else', async () => {
    expect(run(file())).toEqual({
      customers: { added: ['anna@berger.example', 'lukas@steiner.example'], changed: [] },
      orders: { added: 1, changed: 0, events: 2 },
      documents: { added: 1, changed: 0 },
    });
    const [, password] = await command('reset-password', 'anna@berger.example', '--by', 'office@us.example');
    const cookie = (await login('anna@berger.example', password!).expect(200)).headers['set-cookie']![0]!;
    const get = (path: string) => request(app()).get(path).set('Cookie', cookie);
    const { orders } = (await get('/api/orders').expect(200)).body;
    expect(orders).toEqual([expect.objectContaining({ order_no: 'SO-1', status: 'shipped', total_cents: 25000, currency: 'EUR', placed_at: '2026-03-01T09:30:00.000Z', document_count: 1 })]);
    const { documents } = (await get('/api/documents').expect(200)).body;
    expect(documents[0]).toMatchObject({ filename: 'rg.pdf', order_no: 'SO-1', size_bytes: 12 });
    const download = await get(`/api/documents/${documents[0].id}/download`).expect(200);
    expect(Buffer.from(download.body).toString()).toBe('%PDF-1 first');

    const [, other] = await command('reset-password', 'lukas@steiner.example', '--by', 'office@us.example');
    const lukas = (await login('lukas@steiner.example', other!).expect(200)).headers['set-cookie']![0]!;
    await request(app()).get(`/api/orders/${orders[0].id}`).set('Cookie', lukas).expect(404);
  });

  it('the same file again changes nothing', () => {
    run(file());
    const before = readdirSync(docs);
    expect(run(file())).toEqual({ customers: { added: [], changed: [] }, orders: { added: 0, changed: 0, events: 0 }, documents: { added: 0, changed: 0 } });
    expect(readdirSync(docs)).toEqual(before);
  });

  it('a later file adds to the timeline, replaces items and a new version of a document', () => {
    run(file());
    const next = file();
    next.customers = [{ email: 'anna@berger.example', name: 'Anna Berger', company: 'Berger & Co GmbH' }];
    next.orders[0]!.items = [{ sku: 'HW-1', description: 'Printer', quantity: 1, unit_price_cents: 12990 }];
    next.orders[0]!.events = [{ status: 'delivered', at: '2026-03-05' }] as never;
    writeFileSync(join(dir, 'rg.pdf'), '%PDF-1 corrected');
    expect(run(next)).toEqual({ customers: { added: [], changed: ['anna@berger.example'] }, orders: { added: 0, changed: 1, events: 1 }, documents: { added: 0, changed: 1 } });
    expect(db.prepare('SELECT status, total_cents, placed_at FROM orders').get()).toEqual({ status: 'delivered', total_cents: 12990, placed_at: '2026-03-01T09:30:00.000Z' });
    expect(count('order_events')).toBe(3);
    // One file per document: the version it replaced is gone.
    expect(readdirSync(docs)).toHaveLength(1);
    expect(count('documents')).toBe(1);
  });

  it('names every mistake and writes nothing', () => {
    const bad = file();
    bad.customers[1]!.email = 'ANNA@berger.example';
    bad.orders[0]!.items[0]!.quantity = 1.5;
    bad.orders[0]!.events[0]!.at = '2026-02-30';
    bad.orders[0]!.events[1]!.status = 'lost';
    bad.documents[0]!.file = 'missing.pdf';
    const found = problems(bad);
    expect(found).toHaveLength(5);
    expect(found[0]).toBe('customers[1]: customer anna@berger.example is in the file twice');
    expect(found.join('\n')).toMatch(/quantity must be a whole number[\s\S]*events\[0\]\.at must be a date[\s\S]*events\[1\]\.status[\s\S]*missing\.pdf is not there/);
    expect(count('customers')).toBe(0);
    expect(problems([])).toEqual(['the file must hold one object with customers, orders and documents']);
    expect(problems({ kunden: [] })).toEqual(['unknown section "kunden"']);
  });

  it("refuses another customer's order and document, and leaves no file behind", () => {
    run(file());
    const theft = file();
    theft.orders[0]!.customer = 'lukas@steiner.example';
    expect(problems({ orders: theft.orders })).toEqual(['orders[0]: SO-1 belongs to another customer']);
    writeFileSync(join(dir, 'new.pdf'), 'x');
    const first = { customer: 'anna@berger.example', doc_type: 'statement', title: 'S', file: 'new.pdf', created_at: '2026-03-04' };
    expect(problems({ documents: [first, { ...theft.documents[0]!, customer: 'lukas@steiner.example' }, { ...first, customer: 'x@y.example' }] })).toEqual([
      'documents[1]: lukas@steiner.example has no order SO-1',
      'documents[2]: there is no customer x@y.example — neither in the portal nor in this file',
    ]);
    expect(count('documents')).toBe(1);
    expect(readdirSync(docs)).toHaveLength(1);
  });
});

describe('the command', () => {
  it('adds a customer who can sign in, names who did it, and never prints the password twice', async () => {
    const [, password] = await command('add-customer', 'Eva@Neu.example', '--name', 'Eva Neu', '--company', 'Neu OG', '--by', 'office@us.example');
    await login('eva@neu.example', password!).expect(200);
    expect(audited).toEqual([{ actor: 'office@us.example', action: 'customer.created', resource: 'customer:1' }]);
    expect(JSON.stringify(audited)).not.toContain(password);
    await expect(command('add-customer', 'eva@neu.example', '--name', 'E', '--company', 'N', '--by', 'x')).rejects.toThrow('eva@neu.example is already a customer');
    expect(await command('list')).toEqual(['eva@neu.example\tNeu OG\tEva Neu\tcan sign in']);
  });

  it('a new password ends the sessions the old one opened', async () => {
    const [, first] = await command('add-customer', 'eva@neu.example', '--name', 'Eva', '--company', 'Neu', '--by', 'x');
    const cookie = (await login('eva@neu.example', first!).expect(200)).headers['set-cookie']![0]!;
    await command('reset-password', 'eva@neu.example', '--by', 'x');
    await request(app()).get('/api/me').set('Cookie', cookie).expect(401);
    await login('eva@neu.example', first!).expect(401);
  });

  it('an imported customer cannot sign in before a password was issued', async () => {
    writeFileSync(join(dir, 'portal.json'), JSON.stringify(file()));
    const said = await command('import', join(dir, 'portal.json'), '--by', 'erp@us.example');
    expect(said).toContain('2 customer(s) cannot sign in yet — "list" shows them, "reset-password <email>" issues a password');
    for (const guess of ['none', '', 'locked']) expect((await login('anna@berger.example', guess)).status).toBe(401);
    expect(audited).toMatchObject([{ actor: 'erp@us.example', action: 'portal.imported', metadata: { customers_added: 2, orders_added: 1, documents_added: 1 } }]);
  });

  it('says what is missing', async () => {
    await expect(command('reset-password', 'a@b.example')).rejects.toThrow('--by names who is doing this');
    await expect(command('add-customer', 'a@b.example', '--by', 'x')).rejects.toThrow('needs --name and --company');
    await expect(command('add-customer', 'a@b.example', '--by', '--name', 'x')).rejects.toThrow('--by needs a value');
    await expect(command('reset-password', 'a@b.example', '--by', 'x')).rejects.toThrow('there is no customer a@b.example');
    await expect(command('delete')).rejects.toThrow('unknown command "delete"');
    await expect(command('import', join(dir, 'no.json'), '--by', 'x')).rejects.toThrow('cannot be read as JSON');
  });
});
