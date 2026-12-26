import Database from 'better-sqlite3';
import { bringForward } from './migrate.js';
import { appendOnly } from './append-only.js';
import { bringUp } from './schema.js';
import { SCHEMA_VERSION } from './schema-version.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS categories (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  sku              TEXT NOT NULL UNIQUE,
  name             TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  vat_rate         NUMERIC NOT NULL CHECK (vat_rate IN (0, 4.9, 7, 10, 13, 19, 20)),
  stock            INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  category_id      INTEGER NOT NULL REFERENCES categories(id),
  accent           TEXT,
  archived         INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_products_category ON products (category_id);

CREATE TABLE IF NOT EXISTS carts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cart_lines (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  cart_id    INTEGER NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity   INTEGER NOT NULL CHECK (quantity > 0),
  UNIQUE (cart_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_cart_lines_cart ON cart_lines (cart_id);

CREATE TABLE IF NOT EXISTS orders (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ref           TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL DEFAULT 'placed'
                  CHECK (status IN ('placed', 'confirmed', 'shipped', 'delivered', 'cancelled')),
  customer_name TEXT NOT NULL,
  email         TEXT NOT NULL,
  address       TEXT NOT NULL,
  paid_at       TEXT,
  -- Who said the money arrived: the admin marking it, or 'customer' when
  -- PS-08 captured the guest's own checkout payment.
  paid_by       TEXT,
  -- The PS-08 intent that paid it. UNIQUE: one intent pays one order once,
  -- however many polls see it succeed (server/online-payments.ts).
  payment_ref   TEXT UNIQUE,
  cancelled_at  TEXT,
  created_at    TEXT NOT NULL,
  -- What the buyer said they are, and as whom; null in orders from before
  -- the shop asked. settings_id is the shop_settings row they ordered under.
  buyer         TEXT CHECK (buyer IN ('business', 'consumer')),
  company       TEXT,
  vat_id        TEXT,
  settings_id   INTEGER REFERENCES shop_settings(id),
  -- Gross, frozen at checkout like the line prices.
  shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK (shipping_cents >= 0),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CHECK (buyer IS NOT 'business' OR company IS NOT NULL),
  CHECK ((paid_at IS NULL) = (paid_by IS NULL))
);

-- Append-only, the latest row applies: who sells here, to whom, and the texts
-- buyers are owed (shared/types.ts ShopSettings, as JSON).
CREATE TABLE IF NOT EXISTS shop_settings (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  data  TEXT NOT NULL,
  actor TEXT NOT NULL,
  at    TEXT NOT NULL
);

-- Consumers' withdrawals as declared (server/withdrawals.ts); a row is only
-- ever marked handled.
CREATE TABLE IF NOT EXISTS withdrawals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id    INTEGER REFERENCES orders(id),
  order_ref   TEXT NOT NULL,
  name        TEXT NOT NULL,
  email       TEXT NOT NULL,
  scope       TEXT NOT NULL,
  received_at TEXT NOT NULL,
  handled_at  TEXT,
  handled_by  TEXT,
  CHECK ((handled_at IS NULL) = (handled_by IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_withdrawals_order ON withdrawals (order_id);

-- Mails PS-03 has taken over (server/mails.ts); a row missing here is due.
CREATE TABLE IF NOT EXISTS mails_sent (
  kind   TEXT    NOT NULL CHECK (kind IN ('order', 'withdrawal')),
  row_id INTEGER NOT NULL,
  at     TEXT    NOT NULL,
  PRIMARY KEY (kind, row_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS order_lines (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id         INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  position         INTEGER NOT NULL,
  product_id       INTEGER NOT NULL REFERENCES products(id),
  sku              TEXT NOT NULL,
  name             TEXT NOT NULL,
  quantity         INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  vat_rate         NUMERIC NOT NULL CHECK (vat_rate IN (0, 4.9, 7, 10, 13, 19, 20))
);
CREATE INDEX IF NOT EXISTS idx_order_lines_order ON order_lines (order_id);
CREATE INDEX IF NOT EXISTS idx_order_lines_product ON order_lines (product_id);

CREATE TABLE IF NOT EXISTS order_events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   TEXT NOT NULL
             CHECK (status IN ('placed', 'confirmed', 'shipped', 'delivered', 'cancelled')),
  at       TEXT NOT NULL,
  note     TEXT,
  -- Who moved it: the admin's username, or 'customer' for the checkout.
  actor    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events (order_id);

-- One row per PS-08 intent a checkout started. Most providers settle
-- after the checkout request, so the intent is remembered to be followed
-- up; status is PS-08's last word, its fact rather than ours. problem is
-- why captured money could not mark the order paid (it was cancelled
-- meanwhile): a person has to look, polling again cannot help.
CREATE TABLE IF NOT EXISTS order_payments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id     INTEGER NOT NULL REFERENCES orders(id),
  intent_id    INTEGER NOT NULL,
  public_id    TEXT    NOT NULL UNIQUE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  status       TEXT    NOT NULL,
  started_at   TEXT    NOT NULL,
  checked_at   TEXT    NOT NULL,
  problem      TEXT,
  -- Who asked PS-08 to give it back; null when nobody did here.
  refund_by    TEXT,
  -- PS-08's word too: asked back, outcome not known yet.
  refund_pending_cents INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_order_payments_order ON order_payments (order_id);

-- Append-only: money given back ('refund'), or a payment that never was one
-- ('correction' — marked paid by mistake). Carries what orders.paid_at,
-- paid_by and payment_ref said, because undoing a payment clears those.
-- 'partial' gives back a part and leaves the order paid; 'returned' is such a
-- part that came back to us, so it counts against the partial ones.
CREATE TABLE IF NOT EXISTS order_refunds (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id     INTEGER NOT NULL REFERENCES orders(id),
  kind         TEXT    NOT NULL CHECK (kind IN ('refund', 'correction', 'partial', 'returned')),
  refunded_on  TEXT    NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  reference    TEXT    NOT NULL,
  actor        TEXT    NOT NULL,
  at           TEXT    NOT NULL,
  paid_at      TEXT    NOT NULL,
  paid_by      TEXT,
  payment_ref  TEXT
);
CREATE INDEX IF NOT EXISTS idx_order_refunds_order ON order_refunds (order_id);
CREATE INDEX IF NOT EXISTS idx_order_refunds_payment ON order_refunds (payment_ref);

CREATE TABLE IF NOT EXISTS order_counters (
  year     INTEGER PRIMARY KEY,
  last_seq INTEGER NOT NULL
);
`;

/**
 * What a column added after the first release says about rows older than it.
 * Nobody wrote down who marked those orders paid or moved them, so the
 * history says 'unknown' rather than naming someone.
 */
const FILL: Record<string, Record<string, string>> = {
  orders: { paid_by: "CASE WHEN paid_at IS NULL THEN NULL ELSE 'unknown' END" },
  order_events: { actor: "'unknown'" },
};

/**
 * Open (or create) the database and ensure the schema exists.
 *
 * Three design rules everything else hangs off:
 *
 * 1. NO STORED TOTALS. Orders store snapshot lines only (sku, name,
 *    quantity, gross unit price in cents, VAT rate). Net, VAT and gross
 *    are always derived from the lines (shared/money.ts), so they
 *    cannot drift. Payment status is derived from `paid_at`.
 *
 * 2. PRICES ARE SNAPSHOTTED AT CHECKOUT. `order_lines` copies sku, name,
 *    unit price and VAT rate out of the catalogue in the checkout
 *    transaction — later price edits never touch an existing order.
 *    Carts, by contrast, always reflect the LIVE catalogue.
 *
 * 3. STOCK CAN NEVER GO NEGATIVE. Checkout validates and decrements in
 *    one transaction, and the CHECK (stock >= 0) is the database-level
 *    backstop — an oversell cannot be committed even by buggy code.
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
  bringForward(db, SCHEMA, FILL);
  db.exec(SCHEMA);
  appendOnly(db, {
    order_events: { erasable: ['note'], goesWith: ['orders', 'order_id'] },
    order_refunds: {},
    mails_sent: {},
  });
}
