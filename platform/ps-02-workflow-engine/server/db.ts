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
      CREATE TABLE IF NOT EXISTS workflow_definitions (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        key        TEXT    NOT NULL,
        version    INTEGER NOT NULL,
        name       TEXT    NOT NULL,
        definition TEXT    NOT NULL,          -- JSON: {initial, steps[], transitions{}, terminal[]}
        enabled    INTEGER NOT NULL DEFAULT 1,
        created_at TEXT    NOT NULL,
        UNIQUE (key, version)
      );

      CREATE TABLE IF NOT EXISTS triggers (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_key TEXT    NOT NULL,
        type         TEXT    NOT NULL
                     CHECK (type IN ('event', 'schedule', 'webhook', 'manual')),
        config       TEXT    NOT NULL DEFAULT '{}',
        enabled      INTEGER NOT NULL DEFAULT 1,
        last_run_at  TEXT,
        created_at   TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS workflow_instances (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_key     TEXT    NOT NULL,
        workflow_version INTEGER NOT NULL,
        trigger_id       INTEGER REFERENCES triggers(id),
        idempotency_key  TEXT,
        input            TEXT    NOT NULL DEFAULT '{}',
        created_at       TEXT    NOT NULL,
        UNIQUE (workflow_key, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS workflow_events (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        instance_id INTEGER NOT NULL REFERENCES workflow_instances(id) ON DELETE CASCADE,
        type        TEXT    NOT NULL
                    CHECK (type IN ('created', 'step_entered', 'step_completed',
                                    'step_failed', 'completed', 'failed')),
        payload     TEXT    NOT NULL DEFAULT '{}',
        created_at  TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhooks (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT    NOT NULL,
        url        TEXT    NOT NULL,
        secret     TEXT    NOT NULL,
        active     INTEGER NOT NULL DEFAULT 1,
        created_at TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        webhook_id      INTEGER NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
        event_type      TEXT    NOT NULL,
        payload         TEXT    NOT NULL,
        status          TEXT    NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'delivered', 'failed', 'dead')),
        attempts        INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT    NOT NULL,
        last_error      TEXT,
        response_status INTEGER,
        created_at      TEXT    NOT NULL,
        updated_at      TEXT    NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_wf_events_instance  ON workflow_events(instance_id, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_deliveries_due      ON webhook_deliveries(status, next_attempt_at);
      CREATE INDEX IF NOT EXISTS idx_triggers_type       ON triggers(type, enabled);
      CREATE INDEX IF NOT EXISTS idx_instances_key       ON workflow_instances(workflow_key);
    `);
    },
  },
  {
    id: 2,
    name: 'event_ingests',
    up(db) {
      // One row per ingested event key. `workflow_instances.idempotency_key`
      // deduped the INSTANCES a replayed event started; nothing deduped the
      // webhook fan-out beside it, so a client that timed out and retried told
      // every subscriber twice. See server/events.ts.
      db.exec(`
      CREATE TABLE IF NOT EXISTS event_ingests (
        key        TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    },
  },
  {
    id: 3,
    name: 'trigger_hook_secrets',
    up(db) {
      // Each webhook trigger's own inbound secret, as a SHA-256 digest (see
      // server/hooks.ts). Webhook triggers created before this have none and
      // answer no hook until their secret is rotated: the URL they were
      // reached by was the stack's machine token, which no longer opens it.
      const columns = db.prepare('PRAGMA table_info(triggers)').all() as { name: string }[];
      if (!columns.some((c) => c.name === 'hook_secret_hash')) {
        db.exec('ALTER TABLE triggers ADD COLUMN hook_secret_hash TEXT');
      }
      db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_triggers_hook_secret ON triggers(hook_secret_hash) WHERE hook_secret_hash IS NOT NULL',
      );
    },
  },
  {
    id: 4,
    name: 'webhook_owner',
    up(db) {
      // A subscription a service made for itself (POST /api/subscriptions)
      // names that caller; it sees and removes only its own. NULL is one the
      // admin set up, as before.
      const columns = db.prepare('PRAGMA table_info(webhooks)').all() as { name: string }[];
      if (!columns.some((c) => c.name === 'owner')) db.exec('ALTER TABLE webhooks ADD COLUMN owner TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_webhooks_owner ON webhooks(owner) WHERE owner IS NOT NULL');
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
    workflow_events: { goesWith: ['workflow_instances', 'instance_id'] },
  });
  return db;
}
