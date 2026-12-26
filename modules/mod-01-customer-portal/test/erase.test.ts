import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../server/db.js';
import { importData } from '../server/import.js';
import { manage } from '../server/manage.js';
import type { AuditInfo } from '../server/platform.js';

/** Erasing a portal customer (GDPR Art. 17): whole, with the files, and nobody else. */

let dir: string;
let docs: string;
let db: Database.Database;
let audited: AuditInfo[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mod01-erase-'));
  docs = join(dir, 'documents');
  db = openDb(':memory:');
  audited = [];
  writeFileSync(join(dir, 'a.pdf'), '%PDF-1 anna');
  writeFileSync(join(dir, 'l.pdf'), '%PDF-1 lukas');
  const of = (customer: string, no: string, file: string) => ({
    order: { order_no: no, customer, currency: 'EUR', items: [{ sku: 'X', description: 'Thing', quantity: 1, unit_price_cents: 100 }], events: [{ status: 'placed', at: '2026-03-01T09:30:00Z', note: `for ${customer}` }] },
    document: { customer, order_no: no, doc_type: 'invoice', title: 'Invoice', file, created_at: '2026-03-03' },
  });
  const anna = of('anna@berger.example', 'SO-1', 'a.pdf');
  const lukas = of('lukas@steiner.example', 'SO-2', 'l.pdf');
  importData(
    db,
    docs,
    {
      customers: [
        { email: 'anna@berger.example', name: 'Anna Berger', company: 'Berger GmbH' },
        { email: 'lukas@steiner.example', name: 'Lukas Steiner', company: 'Steiner KG' },
      ],
      orders: [anna.order, lukas.order],
      documents: [anna.document, lukas.document],
    },
    dir,
  );
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const run = (...argv: string[]) => manage(argv, { db, documentsDir: docs, platform: { audit: async (a: AuditInfo) => void audited.push(a) } as never });

describe('manage erase', () => {
  it('leaves nothing of the customer and all of the other one', async () => {
    const said = await run('erase', 'Anna@berger.example', '--by', 'office@us.example');
    expect(said[0]).toBe('anna@berger.example is erased, with 1 order(s) and 1 document(s)');
    const everything = ['customers', 'orders', 'order_items', 'order_events', 'documents'].map((t) => db.prepare(`SELECT * FROM ${t}`).all());
    expect(everything.map((rows) => rows.length)).toEqual([1, 1, 1, 1, 1]);
    expect(JSON.stringify(everything)).not.toMatch(/anna|berger/i);
    expect(readdirSync(docs)).toHaveLength(1);
  });

  it('is on the trail by number, with who did it and without whom it was', async () => {
    await run('erase', 'anna@berger.example', '--by', 'office@us.example');
    expect(audited).toEqual([{ actor: 'office@us.example', action: 'customer.erased', resource: 'customer:1', metadata: { orders: 1, documents: 1 } }]);
  });

  it('refuses somebody it does not know, and an anonymous operator', async () => {
    await expect(run('erase', 'x@y.example', '--by', 'office@us.example')).rejects.toThrow('x@y.example is not a customer');
    await expect(run('erase', 'anna@berger.example')).rejects.toThrow('--by');
  });
});
