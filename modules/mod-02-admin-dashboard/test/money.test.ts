import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { toCsv } from '../server/csv.js';
import { openDb } from '../server/db.js';
import { validateRecord } from '../server/validate.js';
import { getResource } from '../shared/resources.js';

/** Amounts are integer cents: in the database, over the API, in a filter. Only a person and the export see euros. */
const products = getResource('products')!;
const product = { sku: 'A-1', name: 'A', stock: 1, active: true };

it('takes whole cents only, and no number that is none', () => {
  expect(validateRecord(products, { ...product, price: 1999 })).toMatchObject({ errors: [], values: { price: 1999 } });
  for (const price of [19.99, -1, '1e999', Infinity, 'x', 1e300]) expect(validateRecord(products, { ...product, price }).errors.map((e) => e.field), String(price)).toEqual(['price']);
  expect(validateRecord(products, { ...product, price: 1, stock: '1e999' }).errors.map((e) => e.field)).toEqual(['stock']);
});

it('exports euros, as a number a spreadsheet reads', () => {
  expect(toCsv(products, [{ id: 1, ...product, category: null, price: 124_990 }])).toContain('1,A-1,A,,1249.90,1,');
});

it('turns the euros of an older database into cents, once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'money-'));
  try {
    const path = join(dir, 'data.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, sku TEXT, name TEXT, category TEXT, price REAL, stock REAL, active INTEGER);
      INSERT INTO products VALUES (3, 'A', 'a', NULL, 24.9, 2.5, 1), (7, 'B', 'b', NULL, 0.30000000000000004, 0, 1), (9, 'C', 'c', NULL, 9e999, 0, 1);
    `);
    old.close();
    for (let i = 0; i < 2; i += 1) {
      const db = openDb(path);
      expect(db.prepare('SELECT id, sku, price, typeof(price) AS t, stock FROM products').all()).toEqual([
        { id: 3, sku: 'A', price: 2490, t: 'integer', stock: 2.5 },
        { id: 7, sku: 'B', price: 30, t: 'integer', stock: 0 },
        // An endless price was never one.
        { id: 9, sku: 'C', price: null, t: 'null', stock: 0 },
      ]);
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
