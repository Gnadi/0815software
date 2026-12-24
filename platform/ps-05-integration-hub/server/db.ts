import Database from 'better-sqlite3';
import { appendOnly } from './append-only.js';
import { runMigrations, type Migration } from './migrations.js';
import { gatewaySchema, gatewayWriteSchema } from './gateway.js';
import { browserSchema, signInSchema } from './browser.js';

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
      CREATE TABLE IF NOT EXISTS connections (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        provider              TEXT    NOT NULL,
        name                  TEXT    NOT NULL,
        status                TEXT    NOT NULL DEFAULT 'connected'
                              CHECK (status IN ('connected','disconnected','error')),
        credentials_encrypted TEXT    NOT NULL,   -- AES-256-GCM; never returned
        scopes                TEXT    NOT NULL DEFAULT '',
        external_account      TEXT,
        expires_at            TEXT,
        created_at            TEXT    NOT NULL,
        updated_at            TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connection_events (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
        type          TEXT    NOT NULL
                      CHECK (type IN ('connected','refreshed','revoked','error')),
        meta          TEXT    NOT NULL DEFAULT '{}',
        created_at    TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_events (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        provider        TEXT    NOT NULL,
        connection_id   INTEGER REFERENCES connections(id),
        event_type      TEXT,
        signature_valid INTEGER NOT NULL,
        payload         TEXT    NOT NULL,
        status          TEXT    NOT NULL DEFAULT 'received'
                        CHECK (status IN ('received','processed','ignored')),
        received_at     TEXT    NOT NULL,
        processed_at    TEXT
      );

      CREATE TABLE IF NOT EXISTS sync_jobs (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
        kind          TEXT    NOT NULL,
        status        TEXT    NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','running','done','failed')),
        cursor        TEXT,
        records       INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT    NOT NULL,
        updated_at    TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oauth_states (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        provider   TEXT    NOT NULL,
        state      TEXT    NOT NULL UNIQUE,
        name       TEXT,
        created_at TEXT    NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_connections_provider ON connections(provider);
      CREATE INDEX IF NOT EXISTS idx_conn_events          ON connection_events(connection_id, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_webhook_events       ON webhook_events(provider, received_at, id);
    `);
    },
  },
  {
    id: 2,
    name: 'sync_jobs-records',
    up(db) {
      const cols = db.prepare("PRAGMA table_info('sync_jobs')").all() as { name: string }[];
      if (!cols.some((c) => c.name === 'records')) db.exec('ALTER TABLE sync_jobs ADD COLUMN records INTEGER NOT NULL DEFAULT 0');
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
      `);
    },
  },
  {
    id: 4,
    name: 'connector-gateway',
    // Connectors an agent may use, pinned per approved version (server/gateway.ts).
    up(db) {
      db.exec(gatewaySchema);
    },
  },
  {
    id: 5,
    name: 'gateway-web-kind',
    // The connector "Web" (server/web.ts). SQLite cannot change a CHECK, so
    // a database from migration 4 gets the table rebuilt; versions, accounts
    // and events point at it by name and keep their rows. One built by the
    // current gatewaySchema already allows 'web' and is left alone.
    up(db) {
      const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'gateway_connectors'").get() as { sql: string } | undefined)?.sql ?? '';
      if (sql.includes("'m365_graph','web'")) return;
      // Inside the migration's transaction, with the foreign keys of
      // gateway_versions checked at commit: the rows are put back into a
      // table of the same name before then. (Renaming a copy would not do —
      // SQLite counts the rows orphaned by the drop and only a parent row
      // inserted under the referenced name settles them.)
      db.pragma('defer_foreign_keys = ON');
      const create = /CREATE TABLE IF NOT EXISTS gateway_connectors \([\s\S]*?\n  \);/.exec(gatewaySchema)![0];
      db.exec('CREATE TEMP TABLE gateway_connectors_keep AS SELECT * FROM gateway_connectors');
      db.exec('DROP TABLE gateway_connectors');
      db.exec(create);
      db.exec('INSERT INTO gateway_connectors SELECT * FROM gateway_connectors_keep');
      db.exec('DROP TABLE gateway_connectors_keep');
    },
  },
  {
    id: 6,
    name: 'gateway-browser-kind',
    // The connector "Browser" (server/browser.ts): the same rebuild as
    // migration 5 for the new kind, and the runs' browser sessions at PS-13.
    up(db) {
      db.exec(browserSchema);
      const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'gateway_connectors'").get() as { sql: string } | undefined)?.sql ?? '';
      if (sql.includes("'web','browser'")) return;
      db.pragma('defer_foreign_keys = ON');
      const create = /CREATE TABLE IF NOT EXISTS gateway_connectors \([\s\S]*?\n  \);/.exec(gatewaySchema)![0];
      db.exec('CREATE TEMP TABLE gateway_connectors_keep AS SELECT * FROM gateway_connectors');
      db.exec('DROP TABLE gateway_connectors');
      db.exec(create);
      db.exec('INSERT INTO gateway_connectors SELECT * FROM gateway_connectors_keep');
      db.exec('DROP TABLE gateway_connectors_keep');
    },
  },
  {
    id: 7,
    name: 'gateway-browser-sign-ins',
    // Remembered sign-ins (server/browser.ts), and which agent a run's browser belongs to.
    up(db) {
      const cols = db.prepare('PRAGMA table_info(gateway_browser_sessions)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'agent')) db.exec('ALTER TABLE gateway_browser_sessions ADD COLUMN agent TEXT');
      db.exec(signInSchema);
    },
  },
  {
    id: 8,
    name: 'revoked-without-credentials',
    // Revoking used to keep the credentials (server/app.ts, DELETE /api/connections/:id).
    up(db) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'connections'").get()) return;
      db.exec("UPDATE connections SET credentials_encrypted = '' WHERE status = 'disconnected'");
    },
  },
  {
    id: 9,
    name: 'gateway-writes-once',
    // How each write with a key ended (server/gateway.ts).
    up(db) {
      db.exec(gatewayWriteSchema);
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
    connection_events: { goesWith: ['connections', 'connection_id'] },
    gateway_events: {},
  });
  return db;
}
