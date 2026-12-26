import Database from 'better-sqlite3';
import { appendOnly } from './append-only.js';
import { bringUp } from './schema.js';
import { SCHEMA_VERSION } from './schema-version.js';

/**
 * Open (or create) the database and ensure the schema exists.
 *
 * Design note — the one rule everything else hangs off: `movements` is an
 * APPEND-ONLY ledger of signed quantities. There is no "stock" column
 * anywhere; current levels are always `SUM(quantity)` grouped by
 * (product, warehouse), so they cannot drift. The only mutable counter is
 * `purchase_order_lines.qty_received`, which is PO *progress* metadata,
 * not stock — it is updated in the same transaction that appends the
 * corresponding `po_receipt` movements.
 */
export function openDb(path: string): Database.Database {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  // Every commit reaches the disk before it is confirmed; WAL's default does not promise that.
  db.pragma('synchronous = FULL');
  // What is erased is overwritten, not only unlinked — in the file and in every backup of it.
  db.pragma('secure_delete = ON');
  bringUp(db, SCHEMA_VERSION, schema);
  return db;
}

function schema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS warehouses (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS products (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      sku           TEXT NOT NULL UNIQUE,
      name          TEXT NOT NULL,
      unit          TEXT NOT NULL DEFAULT 'pcs',
      reorder_point REAL NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id    INTEGER PRIMARY KEY AUTOINCREMENT,
      name  TEXT NOT NULL,
      email TEXT
    );

    CREATE TABLE IF NOT EXISTS movements (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id   INTEGER NOT NULL REFERENCES products(id),
      warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
      type         TEXT NOT NULL CHECK (type IN
                     ('receipt', 'transfer_out', 'transfer_in', 'adjustment', 'po_receipt', 'goods_issue')),
      quantity     REAL NOT NULL CHECK (quantity != 0),
      reference    TEXT,
      note         TEXT,
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_movements_product
      ON movements (product_id, warehouse_id);

    CREATE TABLE IF NOT EXISTS purchase_orders (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      po_number   TEXT NOT NULL UNIQUE,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN
                    ('draft', 'ordered', 'partially_received', 'received')),
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS purchase_order_lines (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      po_id        INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
      product_id   INTEGER NOT NULL REFERENCES products(id),
      qty_ordered  REAL NOT NULL CHECK (qty_ordered > 0),
      qty_received REAL NOT NULL DEFAULT 0 CHECK (qty_received >= 0 AND qty_received <= qty_ordered)
    );
    CREATE INDEX IF NOT EXISTS idx_po_lines_po ON purchase_order_lines (po_id);

    -- Goods issued for a delivery in another module (MOD-17), one row per
    -- delivery. UNIQUE (source, reference) makes the booking idempotent: a
    -- retried call books nothing twice. The movements carry the reference.
    CREATE TABLE IF NOT EXISTS goods_issues (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      source       TEXT NOT NULL,
      reference    TEXT NOT NULL,
      warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
      actor        TEXT NOT NULL,
      created_at   TEXT NOT NULL,
      UNIQUE (source, reference)
    );

    -- Goods received against a purchase order in another module (MOD-06),
    -- one row per receipt; the same idempotency as goods_issues.
    CREATE TABLE IF NOT EXISTS goods_receipts (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      source       TEXT NOT NULL,
      reference    TEXT NOT NULL,
      warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
      actor        TEXT NOT NULL,
      created_at   TEXT NOT NULL,
      UNIQUE (source, reference)
    );
  `);

  // Reservations: stock promised to an order in another module (MOD-17), per
  // order and product. `quantity` is what the order needs in total; how much
  // is STILL reserved is derived — that quantity minus what goods issues for
  // the same order took — so a delivery lowers it without anyone writing.
  // Released when the order is cancelled.
  db.exec(`
    CREATE TABLE IF NOT EXISTS reservations (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      source       TEXT    NOT NULL,
      reference    TEXT    NOT NULL,
      product_id   INTEGER NOT NULL REFERENCES products(id),
      warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
      quantity     REAL    NOT NULL CHECK (quantity > 0),
      actor        TEXT    NOT NULL,
      created_at   TEXT    NOT NULL,
      updated_at   TEXT    NOT NULL,
      released_at  TEXT,
      released_by  TEXT,
      UNIQUE (source, reference, product_id)
    );
    CREATE INDEX IF NOT EXISTS idx_reservations_product ON reservations (product_id, warehouse_id);
  `);
  // Which order a goods issue delivers, so it draws down that order's reservation.
  const issueColumns = (db.prepare('PRAGMA table_info(goods_issues)').all() as { name: string }[]).map((c) => c.name);
  if (!issueColumns.includes('order_reference')) db.exec('ALTER TABLE goods_issues ADD COLUMN order_reference TEXT');
  // The delivery note was cancelled: the goods are back, and when, by whom.
  if (!issueColumns.includes('cancelled_at')) {
    db.exec('ALTER TABLE goods_issues ADD COLUMN cancelled_at TEXT; ALTER TABLE goods_issues ADD COLUMN cancelled_by TEXT');
  }
  // What an order's issues took is looked up by (source, order_reference) —
  // UNIQUE (source, reference) cannot serve that, so every reservation read
  // scanned all goods issues.
  db.exec('CREATE INDEX IF NOT EXISTS idx_goods_issues_order ON goods_issues (source, order_reference, warehouse_id)');

  // The manufacturer's GTIN (EAN/UPC), optional: what a scanner reads off the
  // packaging. Unique when present; a product without one is scanned by the
  // Code 128 SKU label this module prints.
  const productColumns = (db.prepare('PRAGMA table_info(products)').all() as { name: string }[]).map((c) => c.name);
  if (!productColumns.includes('barcode')) db.exec('ALTER TABLE products ADD COLUMN barcode TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_barcode ON products (barcode) WHERE barcode IS NOT NULL');

  // A database from before goods issues has the old CHECK on movements.type.
  // SQLite cannot alter a CHECK, so the table is rebuilt once, in one
  // transaction, rows and ids unchanged — the ledger is copied, not rewritten.
  const movements = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'movements'").get() as { sql: string };
  if (!movements.sql.includes("'goods_issue'")) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE movements_next (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          product_id   INTEGER NOT NULL REFERENCES products(id),
          warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
          type         TEXT NOT NULL CHECK (type IN
                         ('receipt', 'transfer_out', 'transfer_in', 'adjustment', 'po_receipt', 'goods_issue')),
          quantity     REAL NOT NULL CHECK (quantity != 0),
          reference    TEXT,
          note         TEXT,
          created_at   TEXT NOT NULL
        );
        INSERT INTO movements_next (id, product_id, warehouse_id, type, quantity, reference, note, created_at)
          SELECT id, product_id, warehouse_id, type, quantity, reference, note, created_at FROM movements;
        DROP TABLE movements;
        ALTER TABLE movements_next RENAME TO movements;
      `);
      // Its index is (re)created below, with every other database's.
    })();
  }

  // An order whose rest will not come is closed by a person, with a reason.
  // Beside the stored progress, not one more value of it: `status` keeps saying
  // how far the deliveries got (purchase-orders.ts derives the one shown).
  const poColumns = (db.prepare('PRAGMA table_info(purchase_orders)').all() as { name: string }[]).map((c) => c.name);
  if (!poColumns.includes('closed_at')) {
    db.transaction(() => {
      db.exec(`
        ALTER TABLE purchase_orders ADD COLUMN closed_at TEXT;
        ALTER TABLE purchase_orders ADD COLUMN closed_by TEXT;
        ALTER TABLE purchase_orders ADD COLUMN close_reason TEXT;
        -- Receipts used to be added up unrounded: 0.7 + 0.1 of 0.8 kg came to
        -- 0.7999999999999999, and the order was never complete.
        UPDATE purchase_order_lines SET qty_received = MIN(ROUND(qty_received, 3), qty_ordered);
        UPDATE purchase_orders SET status = 'received' WHERE status = 'partially_received'
           AND NOT EXISTS (SELECT 1 FROM purchase_order_lines l WHERE l.po_id = purchase_orders.id AND l.qty_received < l.qty_ordered);
      `);
    })();
  }

  // Who booked it (rule 4). Nobody wrote it down before this column, so older
  // lines stay NULL rather than naming someone.
  const movementColumns = (db.prepare('PRAGMA table_info(movements)').all() as { name: string }[]).map((c) => c.name);
  if (!movementColumns.includes('actor')) db.exec('ALTER TABLE movements ADD COLUMN actor TEXT');

  // Stock levels are SUM(quantity) per product and warehouse (ledger.ts).
  // With quantity in the index that sum never touches the table — about five
  // times faster on a large ledger. It serves every lookup the old two-column
  // index did, so that one goes rather than being kept as a duplicate.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_movements_product_qty ON movements (product_id, warehouse_id, quantity);
    DROP INDEX IF EXISTS idx_movements_product;
  `);
  appendOnly(db, {
    movements: {},
    goods_receipts: {},
    goods_issues: { mayChange: ['cancelled_at', 'cancelled_by'] },
  });
}
