import Database from 'better-sqlite3';
import { businessDaySql } from './business-date.js';
import { appendOnly } from './append-only.js';
import { bringUp } from './schema.js';
import { SCHEMA_VERSION } from './schema-version.js';

/**
 * Open (or create) the database and ensure the schema exists.
 *
 * Two design rules everything else hangs off:
 *
 * 1. NO STORED TOTALS. Invoices store line items only (qty, unit net
 *    price in cents, VAT rate). Net, VAT and gross are always derived
 *    from the lines (shared/money.ts), so they cannot drift. Likewise
 *    payment status and "overdue" are derived, never stored.
 *
 * 2. GAPLESS NUMBERING. `invoice_counters` holds one row per year with
 *    the last sequence number handed out. A number is assigned in the
 *    same transaction that flips a draft to `sent` — drafts have no
 *    number (enforced by a CHECK), deleted drafts leave no gap, and a
 *    cancelled invoice keeps its number forever (cancellation is a
 *    status, not a deletion).
 */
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
    // ALTER … RENAME refuses to run while a view names a table that is gone;
    // openDb rebuilds the report views on every open anyway.
    dropReportViews(db);
    db.exec(wider);
    db.exec(`INSERT INTO ${table}_widened SELECT * FROM ${table}`);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${table}_widened RENAME TO ${table}`);
    for (const index of indexes) db.exec(index.sql);
  })();
}

/** Money in per invoice, signed: payments, and what was corrected or went back. */
export const PAYMENT_MOVEMENTS_SQL = `
  SELECT invoice_id, amount_cents FROM payments
  UNION ALL
  SELECT p.invoice_id, -r.amount_cents FROM payment_reversals r JOIN payments p ON p.id = r.payment_id`;

/**
 * Let the archive of issued documents take the plain PDF as well. Rebuilt from
 * its own definition like the tables above — with the archive's triggers off
 * for the length of the transaction, because dropping a table deletes its rows.
 */
function allowStoredPdf(db: Database.Database): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'issued_documents'").get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'pdf'")) return;
  const wider = row.sql
    .replace(/format IN \('xrechnung', 'zugferd', 'ebinterface'\)/, "format IN ('xrechnung', 'zugferd', 'ebinterface', 'pdf')")
    .replace(/^CREATE TABLE\s+"?\w+"?/, 'CREATE TABLE issued_documents_widened');
  if (!wider.includes("'pdf'")) throw new Error('issued_documents cannot be widened — its definition is not one this module wrote');
  db.transaction(() => {
    dropReportViews(db);
    db.exec(`DROP TRIGGER IF EXISTS issued_documents_no_update;
             DROP TRIGGER IF EXISTS issued_documents_no_delete;
             ${wider};
             INSERT INTO issued_documents_widened SELECT * FROM issued_documents;
             DROP TABLE issued_documents;
             ALTER TABLE issued_documents_widened RENAME TO issued_documents;`);
  })();
}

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
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      email      TEXT,
      vat_id     TEXT,
      address    TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS invoices (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      number              TEXT UNIQUE,
      customer_id         INTEGER NOT NULL REFERENCES customers(id),
      status              TEXT NOT NULL DEFAULT 'draft'
                            CHECK (status IN ('draft', 'sent', 'cancelled')),
      issue_date          TEXT,
      due_date            TEXT,
      payment_terms_days  INTEGER NOT NULL DEFAULT 14
                            CHECK (payment_terms_days BETWEEN 0 AND 365),
      note                TEXT,
      cancelled_at        TEXT,
      cancellation_reason TEXT,
      created_at          TEXT NOT NULL,
      CHECK ((status = 'draft') = (number IS NULL)),
      CHECK ((status = 'draft') = (issue_date IS NULL)),
      CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices (customer_id);

    CREATE TABLE IF NOT EXISTS invoice_lines (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id       INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      position         INTEGER NOT NULL,
      description      TEXT NOT NULL,
      quantity         REAL NOT NULL CHECK (quantity > 0),
      unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
      vat_rate         NUMERIC NOT NULL CHECK (vat_rate IN (0, 4.9, 7, 10, 13, 19, 20))
    );
    CREATE INDEX IF NOT EXISTS idx_lines_invoice ON invoice_lines (invoice_id);

    CREATE TABLE IF NOT EXISTS payments (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id   INTEGER NOT NULL REFERENCES invoices(id),
      date         TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      note         TEXT,
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments (invoice_id);

    CREATE TABLE IF NOT EXISTS invoice_counters (
      year     INTEGER PRIMARY KEY,
      last_seq INTEGER NOT NULL
    );

    -- ── Payables: bills we owe, and the bank files that pay them ──────
    -- The other direction of the same module. Everything above is money
    -- coming in; everything below is money going out, and the two share
    -- nothing but the seller identity: our own IBAN is the debtor account
    -- of every transfer, exactly as it is the account printed on every
    -- invoice. See server/bills.ts and shared/sepa.ts.

    CREATE TABLE IF NOT EXISTS creditors (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      -- Normalized (no spaces, upper case) and check-digit validated before
      -- it is ever written. A typo here is money sent to a stranger.
      iban       TEXT NOT NULL,
      bic        TEXT,
      note       TEXT,
      created_at TEXT NOT NULL
    );

    -- Every change to a creditor, one row per field, written in the same
    -- transaction as the change and never updated or deleted — it outlives
    -- the creditor. An IBAN repointed to someone else's account is the
    -- payment fraud this module can do most to stop; this is who did it, and
    -- what it was before. 'confirmed' is a second person vouching for a new
    -- account (server/bills.ts, bankChangeHold).
    CREATE TABLE IF NOT EXISTS creditor_history (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      creditor_id INTEGER NOT NULL,
      event       TEXT    NOT NULL CHECK (event IN ('created', 'changed', 'confirmed', 'deleted')),
      field       TEXT    NOT NULL CHECK (field IN ('name', 'iban', 'bic', 'note')),
      old_value   TEXT,
      new_value   TEXT,
      actor       TEXT    NOT NULL,
      at          TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_creditor_history_creditor ON creditor_history (creditor_id);
    CREATE TRIGGER IF NOT EXISTS creditor_history_no_update BEFORE UPDATE ON creditor_history
      BEGIN SELECT RAISE(ABORT, 'creditor_history is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS creditor_history_no_delete BEFORE DELETE ON creditor_history
      BEGIN SELECT RAISE(ABORT, 'creditor_history is append-only'); END;

    CREATE TABLE IF NOT EXISTS bills (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      creditor_id  INTEGER NOT NULL REFERENCES creditors(id),
      reference    TEXT NOT NULL,
      remittance   TEXT,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      issue_date   TEXT,
      due_date     TEXT NOT NULL,
      note         TEXT,
      paid_at      TEXT,
      cancelled_at TEXT,
      created_at   TEXT NOT NULL,
      -- A bill is settled or abandoned, never both.
      CHECK (paid_at IS NULL OR cancelled_at IS NULL),
      -- Entering the same supplier invoice twice is the cheapest way to pay
      -- it twice, so the database refuses it outright.
      UNIQUE (creditor_id, reference)
    );
    CREATE INDEX IF NOT EXISTS idx_bills_creditor ON bills (creditor_id);

    -- One produced pain.001 file. The debtor block is a SNAPSHOT: the file
    -- the bank holds must stay exactly reproducible even after the seller
    -- letterhead changes underneath it.
    CREATE TABLE IF NOT EXISTS payment_runs (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id     TEXT NOT NULL UNIQUE,
      execution_date TEXT NOT NULL,
      batch_booking  INTEGER NOT NULL DEFAULT 0 CHECK (batch_booking IN (0, 1)),
      debtor_name    TEXT NOT NULL,
      debtor_iban    TEXT NOT NULL,
      debtor_bic     TEXT,
      created_by     TEXT,
      executed_at    TEXT,
      discarded_at   TEXT,
      created_at     TEXT NOT NULL,
      CHECK (executed_at IS NULL OR discarded_at IS NULL)
    );

    -- One transfer in that file, frozen the same way and for the same reason.
    CREATE TABLE IF NOT EXISTS payment_run_items (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id        INTEGER NOT NULL REFERENCES payment_runs(id),
      bill_id       INTEGER NOT NULL REFERENCES bills(id),
      position      INTEGER NOT NULL,
      end_to_end_id TEXT NOT NULL,
      amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
      creditor_name TEXT NOT NULL,
      creditor_iban TEXT NOT NULL,
      creditor_bic  TEXT,
      remittance    TEXT NOT NULL,
      -- Cleared when the run is discarded or the bank refused this transfer —
      -- see the index below.
      active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      UNIQUE (run_id, bill_id)
    );
    CREATE INDEX IF NOT EXISTS idx_run_items_run ON payment_run_items (run_id);

    -- THE INVARIANT OF THIS HALF OF THE MODULE: a bill can be in at most one
    -- live payment run, so it cannot be paid twice. bills.ts checks it before
    -- inserting and reports it as a 409; this index is what makes a check that
    -- somehow slipped — a concurrent request, a future caller — impossible
    -- rather than merely unlikely. It lives in the items table because a
    -- partial index can only read the row it indexes, which is exactly why
    -- "discarded" is a flag here and not a join to payment_runs.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_run_items_live_bill
      ON payment_run_items (bill_id) WHERE active = 1;
  `);

  // ── Additive, idempotent schema evolution ──────────────────────────
  // Guarded ALTERs so an existing database adopts them on the next boot,
  // exactly like the other hand-guarded columns in this catalogue.
  const columns = (table: string): string[] =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

  // ── The three-way match (server/bill-match.ts) ───────────────────────
  // A bill may name the MOD-06 purchase order it is for, with its net amount
  // (POs are priced net). Whether it may be paid is MOD-06's verdict, and
  // every answer is kept — append-only, like everything a payment depends on.
  if (!columns('bills').includes('po_number')) db.exec('ALTER TABLE bills ADD COLUMN po_number TEXT');
  if (!columns('bills').includes('net_cents')) db.exec('ALTER TABLE bills ADD COLUMN net_cents INTEGER CHECK (net_cents IS NULL OR net_cents >= 0)');

  // ── Expense claims from MOD-11 (server/expense-claims.ts) ────────────
  // A bill that pays an employee's approved claim names it. Unique, so a
  // second import finds the bill the first one made instead of paying twice
  // (the creditor's reference is the claim number too, which UNIQUE
  // (creditor_id, reference) already guards; this survives a changed IBAN).
  // When MOD-11 has heard that the bill was paid is kept, so a report that
  // did not get through is sent again.
  if (!columns('bills').includes('expense_claim')) {
    db.exec('ALTER TABLE bills ADD COLUMN expense_claim TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_bills_expense_claim ON bills (expense_claim)');
  }
  if (!columns('bills').includes('expense_reported_at')) db.exec('ALTER TABLE bills ADD COLUMN expense_reported_at TEXT');

  // ── Reading a bill from its document (server/bill-reading.ts) ─────────
  if (!columns('bills').includes('read_from')) db.exec('ALTER TABLE bills ADD COLUMN read_from TEXT');
  if (!columns('bills').includes('document_sha256')) db.exec('ALTER TABLE bills ADD COLUMN document_sha256 TEXT');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_bills_document ON bills (document_sha256);
    -- The supplier's lines, as invoiced (BillLine in shared/types.ts).
    CREATE TABLE IF NOT EXISTS bill_lines (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_id          INTEGER NOT NULL REFERENCES bills(id),
      position         INTEGER NOT NULL CHECK (position >= 1),
      description      TEXT    NOT NULL,
      item_id          TEXT,
      quantity         REAL,
      unit_code        TEXT,
      unit_price_cents INTEGER,
      net_cents        INTEGER NOT NULL,
      vat_rate         REAL,
      UNIQUE (bill_id, position)
    );
    CREATE TABLE IF NOT EXISTS bill_reading_settings (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      settings   TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    );
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_bills_po ON bills (po_number);
    CREATE TABLE IF NOT EXISTS bill_match_checks (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_id         INTEGER NOT NULL REFERENCES bills(id),
      result          TEXT    NOT NULL CHECK (result IN ('matched', 'awaiting_receipt', 'over_invoiced', 'not_ordered', 'unknown_po', 'error')),
      message         TEXT    NOT NULL,
      ordered_cents   INTEGER,
      received_cents  INTEGER,
      invoiced_cents  INTEGER NOT NULL,
      tolerance_cents INTEGER,
      actor           TEXT    NOT NULL,
      checked_at      TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bill_match_checks_bill ON bill_match_checks (bill_id);
    -- A manager's release of one held verdict, with the reason. It covers the
    -- check it answered: a later check (an edit, new receipts) needs its own.
    CREATE TABLE IF NOT EXISTS bill_match_releases (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_id  INTEGER NOT NULL REFERENCES bills(id),
      check_id INTEGER NOT NULL REFERENCES bill_match_checks(id),
      reason   TEXT    NOT NULL,
      actor    TEXT    NOT NULL,
      at       TEXT    NOT NULL
    );
  `);

  // The line-by-line answer of a check: how many lines hold the bill, and MOD-06's verdicts.
  if (!columns('bill_match_checks').includes('line_issues')) db.exec('ALTER TABLE bill_match_checks ADD COLUMN line_issues INTEGER NOT NULL DEFAULT 0');
  if (!columns('bill_match_checks').includes('lines')) db.exec("ALTER TABLE bill_match_checks ADD COLUMN lines TEXT NOT NULL DEFAULT '[]'");
  // Whose purchase order it is, whom the bill would have paid when it was asked, and whether those differ.
  if (!columns('bill_match_checks').includes('supplier_name')) db.exec('ALTER TABLE bill_match_checks ADD COLUMN supplier_name TEXT');
  if (!columns('bill_match_checks').includes('creditor_id')) db.exec('ALTER TABLE bill_match_checks ADD COLUMN creditor_id INTEGER');
  if (!columns('bill_match_checks').includes('supplier_differs')) db.exec('ALTER TABLE bill_match_checks ADD COLUMN supplier_differs INTEGER NOT NULL DEFAULT 0');

  // The PS-11 Customers party this customer is, when the master service is
  // wired. Null in a standalone deployment, which is why it is nullable.
  if (!columns('customers').includes('party_id')) {
    db.exec('ALTER TABLE customers ADD COLUMN party_id INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS idx_customers_party ON customers (party_id)');
  }

  // The offer this invoice was billed from. UNIQUE is what makes importing an
  // accepted offer idempotent: a retry finds the first invoice instead of
  // creating a second one. Among the invoices that stand: a cancelled one
  // bills nothing, and what it billed must be billable again.
  if (!columns('invoices').includes('origin_offer_number')) db.exec('ALTER TABLE invoices ADD COLUMN origin_offer_number TEXT');
  db.exec(`
    DROP INDEX IF EXISTS idx_invoices_origin_offer;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_origin_live ON invoices (origin_offer_number) WHERE status <> 'cancelled';
  `);
  // The offer behind a billed delivery note (transfer: origin.offer) — what
  // keeps the same work from being billed once as an offer and once as delivered.
  if (!columns('invoices').includes('delivers_offer_number')) db.exec('ALTER TABLE invoices ADD COLUMN delivers_offer_number TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_invoices_delivers_offer ON invoices (delivers_offer_number)');

  // What MOD-13 and MOD-17 are to be told about it (server/source-reports.ts).
  // No foreign key: the message that a draft is gone outlives the draft.
  db.exec(`
    CREATE TABLE IF NOT EXISTS source_reports (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      source     TEXT NOT NULL CHECK (source IN ('orders', 'offers')),
      number     TEXT NOT NULL,
      action     TEXT NOT NULL CHECK (action IN ('billed', 'released')),
      invoice_id INTEGER NOT NULL,
      actor      TEXT NOT NULL,
      created_at TEXT NOT NULL,
      sent_at    TEXT,
      problem    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_source_reports_open ON source_reports (id) WHERE sent_at IS NULL AND problem IS NULL;
    CREATE INDEX IF NOT EXISTS idx_source_reports_invoice ON source_reports (invoice_id);
  `);

  // Where a payment run went when PS-12 Banking is wired: the order's public
  // id, when it was handed over, and what the bank said. Null everywhere in a
  // standalone deployment, which is the whole point — the download is still
  // the primary path and always will be.
  //
  // `bank_status` is PS-12's own word for the order and is stored rather than
  // derived, because it is the *bank's* fact, not ours: nothing in this
  // database can recompute "the bank refused it". The run's own status still
  // derives from the timestamps beside it.
  if (!columns('payment_runs').includes('banking_order_id')) {
    db.exec('ALTER TABLE payment_runs ADD COLUMN banking_order_id TEXT');
    db.exec('ALTER TABLE payment_runs ADD COLUMN submitted_at TEXT');
    db.exec('ALTER TABLE payment_runs ADD COLUMN rejected_at TEXT');
    db.exec('ALTER TABLE payment_runs ADD COLUMN bank_status TEXT');
    db.exec('ALTER TABLE payment_runs ADD COLUMN bank_message TEXT');
    // One run, one bank order. A second submission of the same run would be a
    // second payment of the same bills, so it is refused by the schema and not
    // only by the code path that happens to check.
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_banking_order ON payment_runs (banking_order_id)',
    );
  }

  // Set BEFORE the run is handed to PS-12 and cleared only when it is certain
  // the file never left. A crash or a timeout in between leaves it set with no
  // order beside it: the bank may have the file, so the run may not go back to
  // being discardable.
  if (!columns('payment_runs').includes('submission_started_at')) {
    db.exec('ALTER TABLE payment_runs ADD COLUMN submission_started_at TEXT');
  }
  // Which message version the run's file is in. A run from before the column was
  // made as .03, and keeps downloading as the file the bank already has.
  if (!columns('payment_runs').includes('pain_version')) {
    db.exec("ALTER TABLE payment_runs ADD COLUMN pain_version TEXT NOT NULL DEFAULT 'pain.001.001.03'");
  }
  // The payer's address as the file has it (JSON), frozen with the run; null
  // where the file needs none — shared/sepa.ts, needsDebtorAddress.
  if (!columns('payment_runs').includes('debtor_address')) {
    db.exec('ALTER TABLE payment_runs ADD COLUMN debtor_address TEXT');
  }
  // The bank's word on one transfer of a partly executed run.
  if (!columns('payment_run_items').includes('bank_status')) {
    db.exec('ALTER TABLE payment_run_items ADD COLUMN bank_status TEXT');
    db.exec('ALTER TABLE payment_run_items ADD COLUMN bank_message TEXT');
  }

  // Where a payment came from, when it was not typed in by hand.
  //
  // `external_ref` is a BANK booking's identity (shared/matching.ts), and the
  // UNIQUE index on it is the whole point: one arrival can become at most one
  // payment of an invoice, however many times the bookings are fetched, re-read from stored
  // bytes, or offered again by a bank that never saw our receipt.
  //
  // Unique per INVOICE: one transfer may settle several, each with a payment
  // of its own. How much of the booking they use together is checked where
  // they are written (server/receivables.ts).
  //
  // Null for every payment entered by hand, which is every payment in a
  // standalone deployment — and a partial index, so those nulls do not collide
  // with each other.
  if (!columns('payments').includes('external_ref')) {
    db.exec('ALTER TABLE payments ADD COLUMN external_ref TEXT');
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_external ON payments (external_ref, invoice_id) WHERE external_ref IS NOT NULL',
    );
  } else if ((db.pragma('index_info(idx_payments_external)') as unknown[]).length === 1) {
    // Until now the reference alone was unique, and the second invoice of a
    // collective transfer could not be recorded at all.
    db.exec(`DROP INDEX idx_payments_external;
             CREATE UNIQUE INDEX idx_payments_external ON payments (external_ref, invoice_id) WHERE external_ref IS NOT NULL;`);
  }

  // A payment is never edited or deleted. One that was a mistake, or whose
  // money went back (a returned direct debit, a refund), gets a reversal beside
  // it, with the reason and the person; what is paid is payments minus these.
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_reversals (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      payment_id   INTEGER NOT NULL REFERENCES payments(id),
      kind         TEXT    NOT NULL CHECK (kind IN ('correction', 'returned')),
      date         TEXT    NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      reason       TEXT    NOT NULL,
      actor        TEXT    NOT NULL,
      created_at   TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_payment_reversals_payment ON payment_reversals (payment_id);
  `);
  // A bank booking recorded wrongly and corrected can be recorded again on the
  // same invoice: 'attempt' counts those, so the index still refuses the
  // second confirmation of one arrival.
  if (!columns('payments').includes('attempt')) {
    db.exec(`ALTER TABLE payments ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0;
             DROP INDEX IF EXISTS idx_payments_external;
             CREATE UNIQUE INDEX idx_payments_external ON payments (external_ref, invoice_id, attempt) WHERE external_ref IS NOT NULL;`);
  }

  // ── Payments collected through PS-08 (server/online-payments.ts) ──────
  // One row per intent this module started. Most providers settle LATER than
  // the request that charged them, so the intent has to be remembered to be
  // followed up at all. `status` is PS-08's last word and stored for the same
  // reason as payment_runs.bank_status: nothing here can recompute it. Whether
  // the money was booked is NOT stored — it is the payment whose external_ref
  // is `ps08:<public_id>`, and that index's UNIQUE is what makes booking one
  // intent twice impossible however many polls see it succeed.
  db.exec(`
    CREATE TABLE IF NOT EXISTS online_payments (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id   INTEGER NOT NULL REFERENCES invoices(id),
      intent_id    INTEGER NOT NULL,
      public_id    TEXT    NOT NULL UNIQUE,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      started_by   TEXT    NOT NULL,
      started_at   TEXT    NOT NULL,
      status       TEXT    NOT NULL,
      checked_at   TEXT    NOT NULL,
      -- Why money PS-08 captured could not be booked (the invoice was paid or
      -- cancelled meanwhile). A person has to look; polling again cannot help.
      problem      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_online_payments_invoice ON online_payments (invoice_id);
  `);

  // The Austrian special credit transfers: a Finanzamtszahlung (TAXS) or a
  // Postbarzahlung (CPPP) carries a category purpose that an ordinary transfer
  // does not. A property of the whole run rather than of one bill, because
  // that is how they are filed and because ISO 20022 allows PmtTpInf at one
  // level only. Null means an ordinary SEPA credit transfer, which is what
  // every existing run is.
  if (!columns('payment_runs').includes('category_purpose')) {
    db.exec('ALTER TABLE payment_runs ADD COLUMN category_purpose TEXT');
    // Whether a remittance format was configured when this run was made. Null
    // for an ordinary run, which has none to check. Stored rather than derived
    // because the configuration can change and this is a fact about the run.
    db.exec('ALTER TABLE payment_runs ADD COLUMN remittance_checked INTEGER');
  }

  // ── E-invoicing (XRechnung / ZUGFeRD) ──────────────────────────────
  // Germany's 7 % and 19 % and Austria's 13 % beside the original 0 / 10 / 20,
  // and later Austria's 4.9 % on staple foods.
  widenVatRates(db, 'invoice_lines');

  // The customer master data an e-invoice needs and a printed address block
  // does not carry: structured address, where the buyer receives e-invoices,
  // a default buyer reference (the Leitweg-ID of a German public body), and
  // the customer's personal account for the DATEV / BMD export. All nullable —
  // see shared/address.ts for how an empty structured field is filled in.
  if (!columns('customers').includes('country_code')) {
    for (const column of ['street', 'postcode', 'city', 'country_code', 'buyer_reference', 'einvoice_address']) {
      db.exec(`ALTER TABLE customers ADD COLUMN ${column} TEXT`);
    }
    db.exec('ALTER TABLE customers ADD COLUMN debtor_account INTEGER');
  }

  // Dunning: the settings (one row, like the export settings) and the notices
  // that went out — append-only, each the full record of what was claimed on
  // which day, so its letter can be rendered again unchanged (server/dunning.ts).
  db.exec(`
    CREATE TABLE IF NOT EXISTS dunning_settings (
      id          INTEGER PRIMARY KEY CHECK (id = 1),
      settings    TEXT    NOT NULL,
      updated_at  TEXT    NOT NULL,
      updated_by  TEXT
    );
    CREATE TABLE IF NOT EXISTS dunning_notices (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id            INTEGER NOT NULL REFERENCES invoices(id),
      level                 INTEGER NOT NULL CHECK (level >= 1),
      level_name            TEXT    NOT NULL,
      issued_on             TEXT    NOT NULL,
      days_overdue          INTEGER NOT NULL,
      open_cents            INTEGER NOT NULL CHECK (open_cents > 0),
      fee_cents             INTEGER NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
      interest_rate_percent REAL,
      interest_cents        INTEGER NOT NULL DEFAULT 0 CHECK (interest_cents >= 0),
      text                  TEXT    NOT NULL,
      actor                 TEXT    NOT NULL,
      created_at            TEXT    NOT NULL,
      UNIQUE (invoice_id, level)
    );
    CREATE INDEX IF NOT EXISTS idx_dunning_notices_invoice ON dunning_notices(invoice_id);
  `);
  // Who wrote to whom, as of the day the notice went out (server/dunning.ts):
  // the customer may have moved since the invoice, and may move again.
  if (!columns('dunning_notices').includes('seller_snapshot')) {
    db.exec('ALTER TABLE dunning_notices ADD COLUMN seller_snapshot TEXT');
    db.exec('ALTER TABLE dunning_notices ADD COLUMN buyer_snapshot TEXT');
  }

  // Recurring invoices: the template (its draft as JSON — the same shape a
  // draft is validated into) and one row per period that produced a draft.
  // UNIQUE (template, period) is what makes generating idempotent
  // (server/recurring.ts). Runs are history and are never deleted; a run's
  // invoice_id goes NULL if its draft is deleted, and the period stays done.
  db.exec(`
    CREATE TABLE IF NOT EXISTS recurring_invoices (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT    NOT NULL,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      interval    TEXT    NOT NULL CHECK (interval IN ('monthly', 'quarterly', 'yearly')),
      start_date  TEXT    NOT NULL,
      end_date    TEXT,
      active      INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      draft       TEXT    NOT NULL,
      created_at  TEXT    NOT NULL,
      created_by  TEXT    NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recurring_runs (
      template_id  INTEGER NOT NULL REFERENCES recurring_invoices(id),
      period_start TEXT    NOT NULL,
      period_end   TEXT    NOT NULL,
      invoice_id   INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
      created_at   TEXT    NOT NULL,
      actor        TEXT    NOT NULL,
      UNIQUE (template_id, period_start)
    );
  `);

  // Partial credit notes (Teilgutschriften): their own documents, numbered
  // "<invoice>-GS<n>" per invoice, immutable once written — no UPDATE or
  // DELETE path exists (server/credit-notes.ts). Lines are positive amounts,
  // as on any type-381 document; the sign is the document type's.
  db.exec(`
    CREATE TABLE IF NOT EXISTS credit_notes (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id  INTEGER NOT NULL REFERENCES invoices(id),
      seq         INTEGER NOT NULL CHECK (seq >= 1),
      number      TEXT    NOT NULL UNIQUE,
      issue_date  TEXT    NOT NULL,
      reason      TEXT    NOT NULL,
      actor       TEXT    NOT NULL,
      created_at  TEXT    NOT NULL,
      UNIQUE (invoice_id, seq)
    );
    CREATE TABLE IF NOT EXISTS credit_note_lines (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      credit_note_id   INTEGER NOT NULL REFERENCES credit_notes(id),
      position         INTEGER NOT NULL,
      description      TEXT    NOT NULL,
      quantity         REAL    NOT NULL CHECK (quantity > 0),
      unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
      vat_rate         NUMERIC NOT NULL CHECK (vat_rate IN (0, 4.9, 7, 10, 13, 19, 20))
    );
    CREATE INDEX IF NOT EXISTS idx_credit_note_lines_note ON credit_note_lines(credit_note_id);

    -- The cents of VAT a credit note states beyond the rounding of its own
    -- base, so that all of them together take back exactly the invoice's VAT.
    -- Written with the document and part of it, never changed.
    CREATE TABLE IF NOT EXISTS credit_note_vat_rounding (
      credit_note_id INTEGER NOT NULL REFERENCES credit_notes(id),
      vat_rate       NUMERIC NOT NULL,
      cents          INTEGER NOT NULL CHECK (cents <> 0),
      PRIMARY KEY (credit_note_id, vat_rate)
    );
  `);
  widenVatRates(db, 'credit_note_lines');

  // The supplier number a customer assigned us — ebInterface's
  // InvoiceRecipientsBillerID, which the Republic of Austria requires.
  if (!columns('customers').includes('supplier_number')) {
    db.exec('ALTER TABLE customers ADD COLUMN supplier_number TEXT');
  }

  // The customer's register number (BT-47, "HRB 12345"): BR-AE-02 takes it
  // instead of a VAT id for domestic reverse charge (§ 13b UStG), where the
  // law asks for none (review N6).
  if (!columns('customers').includes('registration')) {
    db.exec('ALTER TABLE customers ADD COLUMN registration TEXT');
  }

  // What an issued invoice must keep saying, whatever the master data does
  // later. `seller_snapshot` / `buyer_snapshot` are JSON frozen in the same
  // transaction that assigns the number (server/einvoice-data.ts) — the
  // e-invoice and the PDF read them, so re-downloading an invoice in three
  // years yields the parties as they were on the day it was issued. GoBD and
  // § 14 UStG ask for exactly that; the payment runs already work this way.
  if (!columns('invoices').includes('seller_snapshot')) {
    for (const column of [
      'buyer_reference',
      'delivery_date',
      'tax_exemption_category',
      'tax_exemption_reason',
      'seller_snapshot',
      'buyer_snapshot',
    ]) {
      db.exec(`ALTER TABLE invoices ADD COLUMN ${column} TEXT`);
    }
  }

  // The bookkeeping export settings (DATEV consultant / client number, chart
  // of accounts, revenue accounts, BMD tax codes). One row, edited by the
  // admin on the Settings screen — see server/accounting-export.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounting_settings (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      settings   TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    );

    -- The seller as the admin maintains it on the Settings screen: only the
    -- fields actually filled in, each overriding PS-11 / the SELLER_* env.
    -- See server/seller-settings.ts for the precedence.
    CREATE TABLE IF NOT EXISTS seller_settings (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      settings   TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    );
  `);

  // A database that ran the first e-invoicing build has the settings table
  // without the column saying who saved it.
  if (!columns('accounting_settings').includes('updated_by')) {
    db.exec('ALTER TABLE accounting_settings ADD COLUMN updated_by TEXT');
  }

  // The e-invoice format a customer has to receive (XRechnung, ZUGFeRD,
  // ebInterface, or explicitly none). Set, it is checked before a number is
  // drawn: a frozen invoice that cannot be rendered in it can never be fixed
  // (server/einvoice-data.ts, `assertIssuable`). NULL means nobody decided.
  if (!columns('customers').includes('einvoice_format')) {
    db.exec('ALTER TABLE customers ADD COLUMN einvoice_format TEXT');
  }

  // The documents as they left this module (server/issued-documents.ts).
  // Rendering on every download kept them identical only while the renderer
  // stayed the same; § 14b UStG wants the issued document itself kept for eight
  // years, so the first delivery of a format freezes its bytes here and later
  // downloads serve that row. The triggers make the archive refuse an edit or
  // a deletion instead of relying on no code path trying one.
  allowStoredPdf(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS issued_documents (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id   INTEGER NOT NULL REFERENCES invoices(id),
      document     TEXT    NOT NULL
                     CHECK (document IN ('invoice', 'cancellation') OR document GLOB 'credit_note:[1-9]*'),
      format       TEXT    NOT NULL CHECK (format IN ('xrechnung', 'zugferd', 'ebinterface', 'pdf')),
      number       TEXT    NOT NULL,
      filename     TEXT    NOT NULL,
      content_type TEXT    NOT NULL,
      content      BLOB    NOT NULL,
      sha256       TEXT    NOT NULL,
      renderer     TEXT    NOT NULL,
      created_at   TEXT    NOT NULL,
      created_by   TEXT    NOT NULL,
      UNIQUE (invoice_id, document, format)
    );
    CREATE TRIGGER IF NOT EXISTS issued_documents_no_update BEFORE UPDATE ON issued_documents
    BEGIN SELECT RAISE(ABORT, 'issued documents are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS issued_documents_no_delete BEFORE DELETE ON issued_documents
    BEGIN SELECT RAISE(ABORT, 'issued documents are immutable'); END;

    -- Which of them PS-06 has taken (server/document-archive.ts).
    CREATE TABLE IF NOT EXISTS archive_deliveries (
      issued_document_id INTEGER PRIMARY KEY REFERENCES issued_documents(id),
      archived_at        TEXT,
      attempts           INTEGER NOT NULL,
      last_attempt_at    TEXT    NOT NULL,
      last_error         TEXT
    );

    -- The suppliers' invoices as they arrived (server/bill-documents.ts).
    CREATE TABLE IF NOT EXISTS bill_documents (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_id      INTEGER NOT NULL REFERENCES bills(id),
      filename     TEXT    NOT NULL,
      content_type TEXT    NOT NULL,
      content      BLOB    NOT NULL,
      sha256       TEXT    NOT NULL,
      size         INTEGER NOT NULL,
      created_at   TEXT    NOT NULL,
      created_by   TEXT    NOT NULL,
      UNIQUE (bill_id, sha256)
    );
    CREATE TRIGGER IF NOT EXISTS bill_documents_no_update BEFORE UPDATE ON bill_documents
    BEGIN SELECT RAISE(ABORT, 'incoming documents are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS bill_documents_no_delete BEFORE DELETE ON bill_documents
    BEGIN SELECT RAISE(ABORT, 'incoming documents are immutable'); END;
  `);

  // The day PS-06 confirmed to keep its copy until. NULL on what it took before
  // it knew retention: those are sent once more (server/document-archive.ts).
  if (!columns('archive_deliveries').includes('retain_until')) {
    db.exec('ALTER TABLE archive_deliveries ADD COLUMN retain_until TEXT');
  }

  // Supplier invoices from a mailbox, waiting for a person to make bills of
  // them (server/bill-mailbox.ts, server/incoming-documents.ts). The bytes are
  // emptied when the bill has taken them over; what became no bill is deleted
  // after the retention period, its decisions with it.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_bill_documents_sha256 ON bill_documents (sha256);
    CREATE TABLE IF NOT EXISTS bill_mailbox_settings (
      id         INTEGER PRIMARY KEY CHECK (id = 1),
      settings   TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS incoming_mails (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key    TEXT    NOT NULL UNIQUE,
      message_id    TEXT,
      connection_id INTEGER NOT NULL,
      uidvalidity   INTEGER NOT NULL,
      uid           INTEGER NOT NULL,
      from_name     TEXT,
      from_address  TEXT,
      subject       TEXT    NOT NULL,
      sent_at       TEXT,
      received_at   TEXT    NOT NULL,
      left_out      TEXT
    );
    CREATE TABLE IF NOT EXISTS incoming_documents (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      mail_id      INTEGER NOT NULL REFERENCES incoming_mails(id),
      filename     TEXT    NOT NULL,
      content_type TEXT    NOT NULL,
      content      BLOB,
      sha256       TEXT    NOT NULL,
      size         INTEGER NOT NULL,
      received_at  TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_incoming_documents_mail ON incoming_documents (mail_id);
    CREATE INDEX IF NOT EXISTS idx_incoming_documents_sha256 ON incoming_documents (sha256);
    CREATE TABLE IF NOT EXISTS incoming_decisions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id INTEGER NOT NULL REFERENCES incoming_documents(id) ON DELETE CASCADE,
      decision    TEXT    NOT NULL CHECK (decision IN ('set_aside', 'reopened', 'billed')),
      bill_id     INTEGER REFERENCES bills(id),
      reason      TEXT,
      actor       TEXT    NOT NULL,
      at          TEXT    NOT NULL,
      CHECK ((decision = 'billed') = (bill_id IS NOT NULL)),
      CHECK ((decision = 'set_aside') = (reason IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS idx_incoming_decisions_document ON incoming_decisions (document_id);
    -- One document, at most one bill; and a bill has one mail it came by.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_incoming_decisions_billed ON incoming_decisions (document_id) WHERE decision = 'billed';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_incoming_decisions_bill ON incoming_decisions (bill_id) WHERE bill_id IS NOT NULL;
  `);

  // Which rounding an invoice's line nets are computed with (shared/money.ts,
  // `LineRounding`). Every invoice issued before this column existed was
  // computed in floating point and keeps that: its amounts were sent, paid and
  // booked, and the exact rule would move about one line in a thousand by a cent.
  // Finalizing stamps the current rule; a draft has none yet.
  if (!columns('invoices').includes('line_rounding')) {
    db.transaction(() => {
      db.exec("ALTER TABLE invoices ADD COLUMN line_rounding TEXT CHECK (line_rounding IN ('decimal', 'float'))");
      db.exec("UPDATE invoices SET line_rounding = 'float' WHERE status <> 'draft'");
    })();
  }

  // The service period (BG-14) of an invoice billed for a span of time — a
  // monthly fee — instead of the made-up delivery date and free-text note it
  // used to get. Both or neither; checked by the API (server/app.ts).
  if (!columns('invoices').includes('period_start')) {
    db.exec('ALTER TABLE invoices ADD COLUMN period_start TEXT');
    db.exec('ALTER TABLE invoices ADD COLUMN period_end TEXT');
  }

  // The day an invoice was cancelled, in the business time zone
  // (server/business-date.ts): the date of its cancellation document (BT-2),
  // of its reversal in the DATEV/BMD export and in the ledger. Read off the UTC
  // instant `cancelled_at`, it was the day before between midnight and 01:00 or
  // 02:00 (review N1). Fixed when cancelling, like an issue date, so a later
  // change of BUSINESS_TIMEZONE moves no cancellation that was already
  // exported; earlier rows keep the UTC day they have always shown.
  if (!columns('invoices').includes('cancelled_on')) {
    db.transaction(() => {
      db.exec('ALTER TABLE invoices ADD COLUMN cancelled_on TEXT');
      db.exec('UPDATE invoices SET cancelled_on = substr(cancelled_at, 1, 10) WHERE cancelled_at IS NOT NULL');
    })();
  }

  // The unit a line is billed in (BT-130, shared/units.ts). Every line before
  // it was sent as C62, a piece, and stays that: what went out does not change.
  if (!columns('invoice_lines').includes('unit')) {
    db.exec("ALTER TABLE invoice_lines ADD COLUMN unit TEXT NOT NULL DEFAULT 'C62'");
  }
  if (!columns('credit_note_lines').includes('unit')) {
    db.exec("ALTER TABLE credit_note_lines ADD COLUMN unit TEXT NOT NULL DEFAULT 'C62'");
  }

  // Who cancelled an invoice and who recorded a payment (rule 4: every write
  // names the person). Rows from before the columns stay NULL — nobody can
  // say now who it was, and guessing a name would be worse than none.
  if (!columns('invoices').includes('cancelled_by')) db.exec('ALTER TABLE invoices ADD COLUMN cancelled_by TEXT');
  if (!columns('payments').includes('actor')) db.exec('ALTER TABLE payments ADD COLUMN actor TEXT');

  // The language an invoice was issued in (server/document-language.ts). A
  // format nobody fetched yet, a credit note and the view of the account are
  // drawn later: they must match the paper that is out, not today's
  // DEFAULT_LANGUAGE. NULL on a draft; before this every one was English.
  if (!columns('invoices').includes('language')) {
    db.transaction(() => {
      db.exec('ALTER TABLE invoices ADD COLUMN language TEXT');
      db.exec("UPDATE invoices SET language = 'en' WHERE status <> 'draft'");
    })();
  }

  ensureReportViews(db);
  appendOnly(db, {
    payments: {},
    payment_reversals: {},
    credit_notes: {},
    credit_note_lines: {},
    credit_note_vat_rounding: {},
    dunning_notices: {},
    bill_match_releases: {},
    incoming_documents: { erasable: ['content'], deletable: true },
    incoming_decisions: { goesWith: ['incoming_documents', 'document_id'] },
  });
}

/**
 * shared/money.ts `lineNetCents` in SQL, for line `l` of invoice `i`. The
 * decimal branch is integer arithmetic: ten-thousandths up to 10^10 times a
 * unit price up to 10^8 cents stays inside SQLite's 64-bit integers, and
 * integer division of a non-negative value floors, so `+ 5000` rounds half up.
 */
export function lineNetSql(l: string, i: string): string {
  return (
    `CASE WHEN ${i}.line_rounding = 'float' THEN CAST(ROUND(${l}.quantity * ${l}.unit_price_cents) AS INTEGER) ` +
    `ELSE (CAST(ROUND(${l}.quantity * 10000) AS INTEGER) * ${l}.unit_price_cents + 5000) / 10000 END`
  );
}

function dropReportViews(db: Database.Database): void {
  db.exec(`
    DROP VIEW IF EXISTS report_receivables_aging;
    DROP VIEW IF EXISTS report_payments;
    DROP VIEW IF EXISTS report_invoice_lines;
    DROP VIEW IF EXISTS report_invoices;
    DROP VIEW IF EXISTS report_credit_notes;
  `);
}

/**
 * The published REPORTING CONTRACT — `report_*` views (docs/REPORTING-CONTRACT.md).
 *
 * The tables above are this module's private business, free to be refactored.
 * These five views are the public surface anything else — MOD-08 Reporting
 * Suite, an operator with `sqlite3`, a nightly dump — is allowed to read, and
 * they are what stays stable across schema changes. Adding a column is fine;
 * renaming or removing one is a breaking change to the contract.
 *
 * Three rules the views encode, so a consumer cannot get them wrong:
 *
 * 1. DRAFTS NEVER APPEAR. A draft has no number and no issue date; it is not a
 *    business fact yet. Every view filters `status <> 'draft'`.
 * 2. MONEY IS COMPUTED EXACTLY AS shared/money.ts COMPUTES IT — line net is
 *    rounded PER LINE, with the invoice's own `line_rounding` (`lineNetSql`),
 *    VAT is rounded ONCE PER RATE on that rate's tax base, gross is their sum.
 *    Nothing is re-derived with different rounding, and api.test.ts and
 *    money.test.ts assert a view total equals computeTotals() for the same
 *    invoice. (SQLite's round() and JS's Math.round() agree on the
 *    non-negative values this schema allows: quantity > 0, unit price >= 0.)
 * 3. CANCELLED INVOICES ARE INCLUDED AND MARKED, so a report can filter them
 *    rather than silently miss numbers that were issued. Every row-level view
 *    carries the flag, not just the header: `report_invoices` and
 *    `report_invoice_lines` as `status` / `is_cancelled`, `report_payments` as
 *    `invoice_status` / `invoice_is_cancelled` (disambiguated, because that
 *    view already carries payment-level fields). Only
 *    `report_receivables_aging` drops them — a cancelled invoice is not a
 *    receivable.
 *
 * NO TABLE CHANGES: this migration only ever touches views.
 *
 * The views are DROPPED AND RECREATED on every open, deliberately. A view
 * holds no data, so rebuilding one costs nothing and loses nothing — whereas
 * `CREATE VIEW IF NOT EXISTS` is inert on any database that has already run
 * it, which would mean an added column reached fresh test databases and never
 * reached a deployed stack. Tests would pass while the contract stayed broken
 * in production. Rebuilding is what makes the "adding a column is a compatible
 * change" promise in docs/REPORTING-CONTRACT.md actually true on upgrade.
 *
 * Order matters in one direction only: `report_receivables_aging` reads
 * `report_invoices`, so drop runs in reverse dependency order and create in
 * dependency order.
 */
function ensureReportViews(db: Database.Database): void {
  // Reverse dependency order: dependants first.
  dropReportViews(db);

  // SQLite has no IANA zones; the expression carries the zone's offsets.
  const today = businessDaySql();
  db.exec(`
    -- One row per partial credit note, with its own money — rounded as any
    -- document is: per line, then VAT once per rate on its own base. A credit
    -- note always belongs to an issued invoice, so there is no draft to hide;
    -- it carries its invoice's number and cancellation state.
    CREATE VIEW report_credit_notes AS
    SELECT
      cn.number                                          AS credit_note_number,
      i.number                                           AS invoice_number,
      cn.issue_date                                      AS issue_date,
      cn.reason                                          AS reason,
      c.id                                               AS customer_id,
      c.name                                             AS customer_name,
      COALESCE(t.net_cents, 0)                           AS net_cents,
      COALESCE(t.vat_cents, 0) + COALESCE(vr.cents, 0)   AS vat_cents,
      COALESCE(t.net_cents, 0) + COALESCE(t.vat_cents, 0) + COALESCE(vr.cents, 0) AS gross_cents,
      i.status                                           AS invoice_status,
      CASE WHEN i.status = 'cancelled' THEN 1 ELSE 0 END  AS invoice_is_cancelled
    FROM credit_notes cn
    JOIN invoices i ON i.id = cn.invoice_id
    JOIN customers c ON c.id = i.customer_id
    LEFT JOIN (
      SELECT
        credit_note_id,
        SUM(base_cents)                                    AS net_cents,
        SUM(CAST(ROUND(base_cents * vat_rate / 100.0) AS INTEGER)) AS vat_cents
      FROM (
        SELECT
          l.credit_note_id,
          l.vat_rate,
          SUM(${lineNetSql('l', 'li')}) AS base_cents
        FROM credit_note_lines l
        JOIN credit_notes lcn ON lcn.id = l.credit_note_id
        JOIN invoices li ON li.id = lcn.invoice_id
        GROUP BY l.credit_note_id, l.vat_rate
      )
      GROUP BY credit_note_id
    ) t ON t.credit_note_id = cn.id
    LEFT JOIN (
      SELECT credit_note_id, SUM(cents) AS cents FROM credit_note_vat_rounding GROUP BY credit_note_id
    ) vr ON vr.credit_note_id = cn.id;

    -- One row per non-draft invoice: the header, the customer, the money.
    -- Key: invoice_number (unique, immutable — kept even when cancelled).
    CREATE VIEW report_invoices AS
    SELECT
      i.number                                        AS invoice_number,
      i.issue_date                                    AS issue_date,
      i.due_date                                      AS due_date,
      i.status                                        AS status,
      CASE WHEN i.status = 'cancelled' THEN 1 ELSE 0 END AS is_cancelled,
      i.cancelled_at                                  AS cancelled_at,
      i.cancellation_reason                           AS cancellation_reason,
      i.payment_terms_days                            AS payment_terms_days,
      c.id                                            AS customer_id,
      c.name                                          AS customer_name,
      c.vat_id                                        AS customer_vat_id,
      COALESCE(t.net_cents, 0)                        AS net_cents,
      COALESCE(t.vat_cents, 0)                        AS vat_cents,
      COALESCE(t.net_cents, 0) + COALESCE(t.vat_cents, 0) AS gross_cents,
      COALESCE(p.paid_cents, 0)                       AS paid_cents,
      -- What is still owed: gross less credit notes less payments. Negative
      -- when a credit note followed full payment — the customer is in credit.
      COALESCE(t.net_cents, 0) + COALESCE(t.vat_cents, 0) - COALESCE(cr.credited_cents, 0) - COALESCE(p.paid_cents, 0)
                                                      AS outstanding_cents,
      -- Whole days past due_date, and only while money is still owed. 0 for a
      -- settled, cancelled or not-yet-due invoice, so it never reads as debt.
      -- Counted from today in the business time zone, as the screens count it.
      CASE
        WHEN i.due_date IS NULL THEN 0
        WHEN COALESCE(t.net_cents, 0) + COALESCE(t.vat_cents, 0) - COALESCE(cr.credited_cents, 0) - COALESCE(p.paid_cents, 0) <= 0 THEN 0
        WHEN i.status = 'cancelled' THEN 0
        WHEN ${today} <= i.due_date THEN 0
        ELSE CAST(julianday(${today}) - julianday(i.due_date) AS INTEGER)
      END                                             AS days_overdue,
      -- Appended, not inserted: a consumer reading by position keeps working.
      COALESCE(cr.credited_cents, 0)                  AS credited_cents,
      -- The cancellation's own date, the business day of cancelled_at.
      i.cancelled_on                                  AS cancelled_on
    FROM invoices i
    JOIN customers c ON c.id = i.customer_id
    LEFT JOIN (
      -- VAT is rounded once per rate on that rate's base, never per line.
      SELECT
        invoice_id,
        SUM(base_cents)                                    AS net_cents,
        SUM(CAST(ROUND(base_cents * vat_rate / 100.0) AS INTEGER)) AS vat_cents
      FROM (
        -- The line net is rounded per line, then summed per rate.
        SELECT
          l.invoice_id,
          l.vat_rate,
          SUM(${lineNetSql('l', 'li')}) AS base_cents
        FROM invoice_lines l
        JOIN invoices li ON li.id = l.invoice_id
        GROUP BY l.invoice_id, l.vat_rate
      )
      GROUP BY invoice_id
    ) t ON t.invoice_id = i.id
    LEFT JOIN (
      SELECT invoice_id, SUM(amount_cents) AS paid_cents FROM (${PAYMENT_MOVEMENTS_SQL}) GROUP BY invoice_id
    ) p ON p.invoice_id = i.id
    LEFT JOIN (
      SELECT i2.id AS invoice_id, SUM(r.gross_cents) AS credited_cents
      FROM report_credit_notes r JOIN invoices i2 ON i2.number = r.invoice_number
      GROUP BY i2.id
    ) cr ON cr.invoice_id = i.id
    WHERE i.status <> 'draft';

    -- Line-level detail, joined to the invoice number a reader can cite.
    -- Carries the PARENT invoice's cancellation state: without it a plain
    -- SUM(line_net_cents) silently counts revenue that was cancelled.
    CREATE VIEW report_invoice_lines AS
    SELECT
      i.number                                          AS invoice_number,
      i.issue_date                                      AS issue_date,
      l.position                                        AS line_position,
      l.description                                     AS description,
      l.quantity                                        AS quantity,
      l.unit_price_cents                                AS unit_price_cents,
      l.vat_rate                                        AS vat_rate,
      ${lineNetSql('l', 'i')} AS line_net_cents,
      i.status                                          AS status,
      CASE WHEN i.status = 'cancelled' THEN 1 ELSE 0 END AS is_cancelled,
      -- Appended: UN/ECE Rec 20, C62 for a piece and for every line before units.
      l.unit                                            AS unit_code
    FROM invoice_lines l
    JOIN invoices i ON i.id = l.invoice_id
    WHERE i.status <> 'draft';

    -- Payments, joined to the invoice they settle and the customer who paid.
    -- The invoice's cancellation state is named invoice_* here: this view
    -- already carries payment-level fields, so an unqualified "status" would
    -- read as the payment's own.
    -- reversed_cents is what of the payment was taken back (recorded wrongly,
    -- or the money returned); received and kept is amount_cents - reversed_cents.
    CREATE VIEW report_payments AS
    SELECT
      pay.id                                            AS payment_id,
      i.number                                          AS invoice_number,
      c.id                                              AS customer_id,
      c.name                                            AS customer_name,
      pay.date                                          AS payment_date,
      pay.amount_cents                                  AS amount_cents,
      pay.note                                          AS note,
      i.status                                          AS invoice_status,
      CASE WHEN i.status = 'cancelled' THEN 1 ELSE 0 END AS invoice_is_cancelled,
      COALESCE((SELECT SUM(r.amount_cents) FROM payment_reversals r WHERE r.payment_id = pay.id), 0) AS reversed_cents
    FROM payments pay
    JOIN invoices i ON i.id = pay.invoice_id
    JOIN customers c ON c.id = i.customer_id
    WHERE i.status <> 'draft';

    -- Open receivables per customer in the conventional aging buckets.
    -- Cancelled invoices are excluded (not a receivable); so is anything
    -- already settled, which is why every row has outstanding_cents > 0.
    CREATE VIEW report_receivables_aging AS
    SELECT
      customer_id,
      customer_name,
      customer_vat_id,
      COUNT(*)                                                            AS open_invoice_count,
      SUM(outstanding_cents)                                              AS outstanding_cents,
      SUM(CASE WHEN days_overdue = 0                          THEN outstanding_cents ELSE 0 END) AS current_cents,
      SUM(CASE WHEN days_overdue BETWEEN 1 AND 30             THEN outstanding_cents ELSE 0 END) AS overdue_1_30_cents,
      SUM(CASE WHEN days_overdue BETWEEN 31 AND 60            THEN outstanding_cents ELSE 0 END) AS overdue_31_60_cents,
      SUM(CASE WHEN days_overdue BETWEEN 61 AND 90            THEN outstanding_cents ELSE 0 END) AS overdue_61_90_cents,
      SUM(CASE WHEN days_overdue > 90                         THEN outstanding_cents ELSE 0 END) AS overdue_90_plus_cents
    FROM report_invoices
    WHERE is_cancelled = 0 AND outstanding_cents > 0
    GROUP BY customer_id, customer_name, customer_vat_id;
  `);
}
