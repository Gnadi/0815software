import Database from 'better-sqlite3';
import { appendOnly } from './append-only.js';
import { bringUp } from './schema.js';
import { SCHEMA_VERSION } from './schema-version.js';

/**
 * Let a line table that is already there take every rate `shared/vat.ts` knows.
 * A CHECK cannot be altered in SQLite, so the table is rebuilt from its OWN
 * definition with only the CHECK changed — columns added to it since keep their
 * place and their values. Same rows, same ids, same indexes.
 */
function widenVatRates(db: Database.Database, table: string): void {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string };
  if (sql.includes('4.9')) return;
  const wider = sql
    .replace(/vat_rate\s+INTEGER\s+NOT NULL\s+CHECK \(vat_rate IN \([\d, ]+\)\)/, 'vat_rate NUMERIC NOT NULL CHECK (vat_rate IN (0, 4.9, 7, 10, 13, 19, 20))')
    .replace(/^CREATE TABLE\s+"?\w+"?/, `CREATE TABLE ${table}_widened`);
  if (!wider.includes('4.9')) throw new Error(`${table}: the VAT rates of this database cannot be widened — its definition is not one this module wrote`);
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table) as { sql: string }[];
  db.transaction(() => {
    db.exec(wider);
    db.exec(`INSERT INTO ${table}_widened SELECT * FROM ${table}`);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${table}_widened RENAME TO ${table}`);
    for (const index of indexes) db.exec(index.sql);
  })();
}

/**
 * Open (or create) the database and ensure the schema exists.
 *
 * Three design rules everything else hangs off:
 *
 * 1. NO STORED TOTALS. Offers store line items only (qty, unit net price
 *    in cents, VAT rate, per-line discount %). Net, VAT and gross are
 *    always derived from the lines (shared/money.ts), so they cannot
 *    drift. "expired" is derived from the validity date too, never
 *    stored.
 *
 * 2. GAPLESS NUMBERING. `offer_counters` holds one row per year with the
 *    last sequence number handed out. A number is assigned in the same
 *    transaction that flips a draft to `sent` — drafts have no number
 *    (enforced by a CHECK, so a numbered draft is unrepresentable),
 *    deleted drafts leave no gap, and an accepted / rejected / withdrawn
 *    / superseded offer keeps its number forever.
 *
 * 3. APPEND-ONLY HISTORY. Every lifecycle transition writes a row to
 *    `offer_events` (actor + when + note). The stored status is just the
 *    latest transition; the timeline is the audit trail and is never
 *    rewritten. Revisions form an append-only supersession chain through
 *    `offers.supersedes_id`.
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
    CREATE TABLE IF NOT EXISTS customers (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      name           TEXT NOT NULL,
      contact_person TEXT,
      email          TEXT,
      vat_id         TEXT,
      address        TEXT,
      archived_at    TEXT,
      created_at     TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS offers (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      number        TEXT UNIQUE,
      customer_id   INTEGER NOT NULL REFERENCES customers(id),
      title         TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft', 'sent', 'accepted', 'rejected', 'withdrawn', 'superseded')),
      valid_until   TEXT,
      intro         TEXT,
      terms         TEXT,
      sent_at       TEXT,
      supersedes_id INTEGER REFERENCES offers(id),
      created_at    TEXT NOT NULL,
      -- Drafts have no number; everything numbered has left draft. A
      -- numbered draft (or an un-numbered sent offer) is impossible.
      CHECK ((status = 'draft') = (number IS NULL)),
      CHECK ((status = 'draft') = (sent_at IS NULL)),
      -- A sent (and beyond) offer always has a validity date.
      CHECK ((status = 'draft') OR (valid_until IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_offers_customer ON offers (customer_id);
    CREATE INDEX IF NOT EXISTS idx_offers_supersedes ON offers (supersedes_id);

    CREATE TABLE IF NOT EXISTS offer_lines (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      offer_id         INTEGER NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
      position         INTEGER NOT NULL,
      description      TEXT NOT NULL,
      quantity         REAL NOT NULL CHECK (quantity > 0),
      unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
      vat_rate         NUMERIC NOT NULL CHECK (vat_rate IN (0, 4.9, 7, 10, 13, 19, 20)),
      discount_percent REAL NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent <= 100)
    );
    CREATE INDEX IF NOT EXISTS idx_lines_offer ON offer_lines (offer_id);

    CREATE TABLE IF NOT EXISTS offer_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      offer_id   INTEGER NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
      event      TEXT NOT NULL
                   CHECK (event IN ('created', 'sent', 'accepted', 'rejected', 'withdrawn', 'superseded', 'revised')),
      actor      TEXT NOT NULL,
      note       TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_offer ON offer_events (offer_id);

    CREATE TABLE IF NOT EXISTS offer_counters (
      year     INTEGER PRIMARY KEY,
      last_seq INTEGER NOT NULL
    );
  `);

  // ── Additive, idempotent schema evolution ──────────────────────────
  // Guarded ALTERs so an existing database adopts them on the next boot,
  // exactly like MOD-04's (server/db.ts).
  const columns = (table: string): string[] =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

  // Until every rate MOD-04 can bill was allowed here, a line took 0, 10 or 20 %.
  widenVatRates(db, 'offer_lines');

  // The PS-11 Customers party this customer is, when the master service is
  // wired. Null in a standalone deployment, which is why it is nullable.
  //
  // This module already RESOLVED the party on every customer it created and
  // then threw the id away, which cost two things. A shell asking "show me
  // everything for this customer" had no column to filter on here, so the
  // offers widget answered a question about all customers while sitting next
  // to widgets that had narrowed to one. And an exported transfer carried
  // `party_id: null`, leaving MOD-04 to re-match the party by name and VAT id
  // when both modules had already agreed on an id for it.
  if (!columns('customers').includes('party_id')) {
    db.exec('ALTER TABLE customers ADD COLUMN party_id INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS idx_customers_party ON customers (party_id)');
  }

  // Where a quote came from, when it was not typed here — the reference of the
  // document transfer it was imported from, e.g. `DEAL-42` for a MOD-10 deal.
  // Null for every offer someone wrote in this module, which is most of them.
  //
  // This is what makes an import IDEMPOTENT: a unique index means a second
  // import of the same deal finds the draft the first one produced instead of
  // creating a rival quote for the same piece of work. `NULLS DISTINCT` is
  // SQLite's default for unique indexes, so the many offers with no origin do
  // not collide with each other.
  if (!columns('offers').includes('origin_reference')) {
    db.exec('ALTER TABLE offers ADD COLUMN origin_reference TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_origin ON offers (origin_reference)');
  }

  // Who a sent offer went to and who sent it, as they were that day (JSON). A
  // customer who moves, or our own new address, must not change a letter that
  // is already out — nor who an accepted offer is billed to. NULL on a draft.
  if (!columns('offers').includes('recipient')) {
    db.transaction(() => {
      db.exec(`
        ALTER TABLE offers ADD COLUMN recipient TEXT;
        ALTER TABLE offers ADD COLUMN sender TEXT;
        -- The master data as it stands is the closest record left of the older ones.
        UPDATE offers SET recipient = (
          SELECT json_object('name', c.name, 'contact_person', c.contact_person, 'email', c.email, 'vat_id', c.vat_id, 'address', c.address)
            FROM customers c WHERE c.id = offers.customer_id)
         WHERE status <> 'draft';
        -- An offer used to be superseded by the mere draft of a revision. Where
        -- none was sent, what the customer holds still stands.
        INSERT INTO offer_events (offer_id, event, actor, note, created_at)
          SELECT o.id, 'revised', 'upgrade', 'Its revision was never sent: valid again', strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            FROM offers o WHERE o.status = 'superseded'
             AND NOT EXISTS (SELECT 1 FROM offers r WHERE r.supersedes_id = o.id AND r.status <> 'draft');
        UPDATE offers SET status = 'sent' WHERE status = 'superseded'
           AND NOT EXISTS (SELECT 1 FROM offers r WHERE r.supersedes_id = offers.id AND r.status <> 'draft');
      `);
    })();
  }

  // The language it was written in. The PDF is drawn from the rows each time it
  // is opened: a company that changes DEFAULT_LANGUAGE must get the letter that
  // is out, not a translation of it. NULL on a draft; before this all were English.
  if (!columns('offers').includes('language')) {
    db.exec("ALTER TABLE offers ADD COLUMN language TEXT; UPDATE offers SET language = 'en' WHERE status <> 'draft'");
  }

  // What other modules made of an accepted offer: an order in MOD-17, an
  // invoice in MOD-04, that invoice gone again. Append-only like offer_events,
  // but not one of them — it is their history, and changes no status here.
  db.exec(`
    CREATE TABLE IF NOT EXISTS offer_followups (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      offer_id   INTEGER NOT NULL REFERENCES offers(id),
      kind       TEXT NOT NULL CHECK (kind IN ('ordered', 'billed', 'bill_withdrawn')),
      reference  TEXT NOT NULL,
      actor      TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (offer_id, kind, reference)
    );
  `);
  appendOnly(db, {
    offer_events: { goesWith: ['offers', 'offer_id'] },
  });
}
