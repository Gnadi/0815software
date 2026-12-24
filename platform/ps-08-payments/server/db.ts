import Database from 'better-sqlite3';
import { appendOnly } from './append-only.js';
import { runMigrations, type Migration } from './migrations.js';

/**
 * Ordered schema migrations. 001 is the v1 baseline — idempotent
 * `CREATE TABLE IF NOT EXISTS`, so databases created before the runner adopt
 * it cleanly. Never edit a shipped migration; append a new one instead.
 */
export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: 'baseline',
    up(db) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS payment_intents (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        public_id       TEXT    NOT NULL UNIQUE,   -- e.g. "pi_<hex>"
        reference       TEXT    NOT NULL,          -- the caller's own reference
        provider        TEXT    NOT NULL DEFAULT 'mock',
        amount_minor    INTEGER NOT NULL,          -- integer minor units (cents)
        currency        TEXT    NOT NULL,
        idempotency_key TEXT    UNIQUE,
        created_at      TEXT    NOT NULL
      );

      -- Append-only: the intent's status is folded from this stream at read time.
      CREATE TABLE IF NOT EXISTS intent_events (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        intent_id    INTEGER NOT NULL REFERENCES payment_intents(id) ON DELETE CASCADE,
        type         TEXT    NOT NULL,             -- created|processing|succeeded|failed|refunded|canceled
        amount_minor INTEGER,                      -- set for refunded events
        meta         TEXT    NOT NULL DEFAULT '{}',
        created_at   TEXT    NOT NULL
      );

      -- Append-only money movements per intent (credit on capture, debit on refund).
      CREATE TABLE IF NOT EXISTS ledger_entries (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        intent_id    INTEGER NOT NULL REFERENCES payment_intents(id) ON DELETE CASCADE,
        direction    TEXT    NOT NULL CHECK (direction IN ('credit','debit')),
        amount_minor INTEGER NOT NULL,
        reason       TEXT    NOT NULL,
        created_at   TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_events (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        provider         TEXT    NOT NULL,
        event_type       TEXT,
        intent_public_id TEXT,
        signature_valid  INTEGER NOT NULL,
        payload          TEXT    NOT NULL,
        received_at      TEXT    NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_intent_events  ON intent_events(intent_id, id);
      CREATE INDEX IF NOT EXISTS idx_ledger_intent  ON ledger_entries(intent_id, id);
      CREATE INDEX IF NOT EXISTS idx_webhook_intent ON webhook_events(intent_public_id, id);
    `);
    },
  },
  {
    id: 2,
    name: 'refund-idempotency',
    up(db) {
      // Refunds get the same replay protection intents already have: a caller
      // whose request timed out has no way to tell whether the money moved,
      // and retrying must not refund a second time.
      db.exec(`
      CREATE TABLE IF NOT EXISTS refund_idempotency (
        key          TEXT    PRIMARY KEY,
        intent_id    INTEGER NOT NULL REFERENCES payment_intents(id) ON DELETE CASCADE,
        amount_minor INTEGER NOT NULL,
        created_at   TEXT    NOT NULL
      );
    `);
    },
  },
  {
    id: 3,
    name: 'webhook-replay',
    // Signatures already accepted, until they could no longer verify anyway
    // (server/webhooks.ts). A second delivery of one is a replay.
    up(db) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_replay (
        provider   TEXT    NOT NULL,
        signature  TEXT    NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (provider, signature)
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_replay_expiry ON webhook_replay(expires_at);
      CREATE INDEX IF NOT EXISTS idx_webhook_received ON webhook_events(received_at);
    `);
    },
  },
  {
    id: 4,
    name: 'provider-references',
    // Which machine asked for the payment (nobody else's token may refund it),
    // what the provider calls the payment (a refund has to name it), the page
    // the customer pays on, and refunds as things of their own: one whose
    // answer got lost must be asked about again, not forgotten.
    up(db) {
      const has = new Set((db.prepare('PRAGMA table_info(payment_intents)').all() as { name: string }[]).map((c) => c.name));
      for (const column of ['caller', 'description', 'provider_ref', 'provider_payment_ref', 'checkout_url', 'checkout_expires_at', 'checked_at']) {
        if (!has.has(column)) db.exec(`ALTER TABLE payment_intents ADD COLUMN ${column} TEXT`);
      }
      db.exec(`
      -- What was asked for. Where it stands is folded from the intent's events
      -- that carry this id in meta: refund_requested, then refunded or
      -- refund_failed, and refund_returned when a finished one came back.
      CREATE TABLE IF NOT EXISTS refunds (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        intent_id       INTEGER NOT NULL REFERENCES payment_intents(id) ON DELETE CASCADE,
        amount_minor    INTEGER NOT NULL,
        idempotency_key TEXT,
        provider_ref    TEXT UNIQUE,
        checked_at      TEXT,
        created_at      TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_refunds_intent ON refunds(intent_id, id);
      CREATE INDEX IF NOT EXISTS idx_refunds_key    ON refunds(idempotency_key);

      INSERT INTO refunds (intent_id, amount_minor, idempotency_key, created_at)
        SELECT intent_id, amount_minor, key, created_at FROM refund_idempotency ORDER BY created_at, key;
      DROP TABLE refund_idempotency;
    `);
    },
  },
];

/** Open (or create) the database, apply pragmas, and run pending migrations. */
export function openDb(path: string): Database.Database {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  // Every commit reaches the disk before it is confirmed; WAL's default does not promise that.
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  // What is erased is overwritten, not only unlinked — in the file and in every backup of it.
  db.pragma('secure_delete = ON');
  runMigrations(db, MIGRATIONS);
  appendOnly(db, {
    intent_events: { goesWith: ['payment_intents', 'intent_id'] },
    ledger_entries: { goesWith: ['payment_intents', 'intent_id'] },
  });
  return db;
}
