import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../server/db.js';
import { addCartItem, checkout, createCart, markPaid } from '../server/store.js';

/**
 * The other upgrade suite re-opens a database this build created, so it
 * cannot see a column that an older build never wrote. This one starts from
 * the shop's first schema, spelled out below, with rows in it.
 */
const FIRST_RELEASE = `
  CREATE TABLE categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
    position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  );
  CREATE TABLE products (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sku TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
    vat_rate INTEGER NOT NULL CHECK (vat_rate IN (0, 10, 20)),
    stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
    category_id INTEGER NOT NULL REFERENCES categories(id),
    accent TEXT, archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    created_at TEXT NOT NULL
  );
  CREATE TABLE orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'placed'
      CHECK (status IN ('placed', 'confirmed', 'shipped', 'delivered', 'cancelled')),
    customer_name TEXT NOT NULL, email TEXT NOT NULL, address TEXT NOT NULL,
    paid_at TEXT, cancelled_at TEXT, created_at TEXT NOT NULL,
    CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
  );
  CREATE TABLE order_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, product_id INTEGER NOT NULL REFERENCES products(id),
    sku TEXT NOT NULL, name TEXT NOT NULL, quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
    vat_rate INTEGER NOT NULL CHECK (vat_rate IN (0, 10, 20))
  );
  CREATE TABLE order_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('placed', 'confirmed', 'shipped', 'delivered', 'cancelled')),
    at TEXT NOT NULL, note TEXT
  );
  CREATE TABLE order_counters (year INTEGER PRIMARY KEY, last_seq INTEGER NOT NULL);

  INSERT INTO categories VALUES (1, 'Mugs', 0, '2026-01-01T00:00:00.000Z');
  INSERT INTO products VALUES (1, 'MUG-1', 'Mug', '', 1290, 20, 8, 1, NULL, 0, '2026-01-01T00:00:00.000Z');
  INSERT INTO orders VALUES (1, 'ORD-2026-0001', 'confirmed', 'Ada', 'ada@example.com', 'Street 1', '2026-02-02T00:00:00.000Z', NULL, '2026-02-01T00:00:00.000Z');
  INSERT INTO orders VALUES (2, 'ORD-2026-0002', 'placed', 'Bob', 'bob@example.com', 'Street 2', NULL, NULL, '2026-02-03T00:00:00.000Z');
  INSERT INTO order_lines VALUES (1, 1, 1, 1, 'MUG-1', 'Mug', 2, 1290, 20);
  INSERT INTO order_events VALUES (1, 1, 'placed', '2026-02-01T00:00:00.000Z', NULL);
  INSERT INTO order_counters VALUES (2026, 2);
`;

let work: string;
let path: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'mod07-migrate-'));
  path = join(work, 'data.db');
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** Table definitions and indexes, without comments, spacing and rename quotes. */
const shapeOf = (db: Database.Database) =>
  (db.prepare("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name <> 'sqlite_sequence' ORDER BY name").all() as { name: string; sql: string }[]).map(
    (r) => `${r.name}: ${r.sql.replace(/--[^\n]*/g, '').replace(/"/g, '').replace(/\s+/g, ' ')}`,
  );

describe('a shop installed with the first release', () => {
  beforeEach(() => {
    const old = new Database(path);
    old.exec(FIRST_RELEASE);
    old.close();
  });

  it('ends up with exactly the schema of a fresh install, and foreign keys on', () => {
    const db = openDb(path);
    const fresh = openDb(':memory:');
    expect(shapeOf(db)).toEqual(shapeOf(fresh));
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    db.close();
    fresh.close();
  });

  it('keeps every row, and does not make up who marked an old order paid', () => {
    const db = openDb(path);
    expect(db.prepare('SELECT id, paid_at, paid_by, payment_ref FROM orders ORDER BY id').all()).toEqual([
      { id: 1, paid_at: '2026-02-02T00:00:00.000Z', paid_by: 'unknown', payment_ref: null },
      { id: 2, paid_at: null, paid_by: null, payment_ref: null },
    ]);
    // The rebuild of `orders` must not cascade into its lines and history.
    expect(db.prepare('SELECT COUNT(*) AS n FROM order_lines').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT actor FROM order_events').all()).toEqual([{ actor: 'unknown' }]);
    db.close();
  });

  it('takes the next order and payment', () => {
    const db = openDb(path);
    const cart = createCart(db);
    addCartItem(db, cart, 1, 1);
    const { orderId } = checkout(db, cart, { customerName: 'Cy', email: 'cy@example.com', address: 'Street 3' });
    markPaid(db, orderId, 'admin');
    expect(orderId).toBe(3);
    expect(db.prepare('SELECT paid_by FROM orders WHERE id = 3').get()).toEqual({ paid_by: 'admin' });
    db.close();
  });

  it('refuses a database a newer version wrote, and leaves it as it was', () => {
    const newer = new Database(path);
    newer.exec('ALTER TABLE orders ADD COLUMN from_the_future TEXT');
    newer.close();
    expect(() => openDb(path)).toThrow(/from_the_future/);
    const db = new Database(path);
    expect(db.prepare('SELECT COUNT(*) AS n FROM orders').get()).toEqual({ n: 2 });
    db.close();
  });
});
