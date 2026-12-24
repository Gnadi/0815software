import Database from 'better-sqlite3';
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
      CREATE TABLE IF NOT EXISTS prompts (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        key            TEXT    NOT NULL UNIQUE,
        name           TEXT    NOT NULL,
        active_version INTEGER NOT NULL DEFAULT 1,
        created_at     TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS prompt_versions (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        prompt_id  INTEGER NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
        version    INTEGER NOT NULL,
        template   TEXT    NOT NULL,       -- JSON: [{role, content with {{vars}}}]
        notes      TEXT,
        created_at TEXT    NOT NULL,
        UNIQUE (prompt_id, version)
      );

      CREATE TABLE IF NOT EXISTS completions (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        provider          TEXT    NOT NULL,
        model             TEXT    NOT NULL,
        prompt_key        TEXT,
        request           TEXT    NOT NULL,
        response          TEXT    NOT NULL,
        prompt_tokens     INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        latency_ms        INTEGER,
        idempotency_key   TEXT UNIQUE,
        created_at        TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS embeddings (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        model      TEXT    NOT NULL,
        input_hash TEXT    NOT NULL,
        input      TEXT    NOT NULL,
        dims       INTEGER NOT NULL,
        vector     TEXT    NOT NULL,       -- JSON number[]
        created_at TEXT    NOT NULL,
        UNIQUE (model, input_hash)
      );

      CREATE TABLE IF NOT EXISTS rag_documents (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        collection TEXT    NOT NULL,
        text       TEXT    NOT NULL,
        embedding  TEXT    NOT NULL,       -- JSON number[]
        created_at TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_runs (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        goal       TEXT    NOT NULL,
        steps      INTEGER NOT NULL,
        transcript TEXT    NOT NULL,       -- JSON ChatMessage[]
        output     TEXT    NOT NULL,
        created_at TEXT    NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_prompt_versions ON prompt_versions(prompt_id, version);
      CREATE INDEX IF NOT EXISTS idx_completions_at  ON completions(created_at, id);
      CREATE INDEX IF NOT EXISTS idx_rag_collection  ON rag_documents(collection);
    `);
    },
  },
  {
    id: 2,
    name: 'extractions',
    up(db) {
      // That a document was read and how — never what it said. Written until
      // invoice reading moved to PS-15 Document Reading; kept, not dropped,
      // so an upgrade loses no customer's record of what was read when.
      db.exec(`
      CREATE TABLE IF NOT EXISTS extractions (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        document_sha256 TEXT    NOT NULL,
        source          TEXT    NOT NULL,   -- e-invoice | text | model
        syntax          TEXT,               -- cii | ubl | ebinterface
        embedded        INTEGER NOT NULL DEFAULT 0,
        provider        TEXT    NOT NULL,
        model           TEXT,
        fields_found    TEXT    NOT NULL,   -- comma-separated field names
        warning_count   INTEGER NOT NULL,
        created_at      TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_extractions_at ON extractions(created_at, id);
    `);
    },
  },
  {
    id: 3,
    name: 'model-connections',
    up(db) {
      // Connections and approved models (server/models.ts). A key is stored
      // only encrypted (AES-256-GCM under AI_ENCRYPTION_KEY); an env
      // connection stores none — its key stays in the environment.
      db.exec(`
      CREATE TABLE IF NOT EXISTS model_connections (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        kind        TEXT    NOT NULL,
        name        TEXT    NOT NULL UNIQUE,
        base_url    TEXT,
        key_enc     TEXT,
        key_hint    TEXT,
        env_key     TEXT    UNIQUE,          -- anthropic | openai | gemini | ollama | kimi; NULL = made by the admin
        disabled    INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT    NOT NULL,
        created_by  TEXT    NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approved_models (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id         INTEGER NOT NULL REFERENCES model_connections(id),
        model                 TEXT    NOT NULL,
        label                 TEXT    NOT NULL,
        supports_tools        INTEGER NOT NULL DEFAULT 0,
        supports_vision       INTEGER NOT NULL DEFAULT 0,
        context_tokens        INTEGER,
        input_cents_per_mtok  INTEGER NOT NULL DEFAULT 0,
        output_cents_per_mtok INTEGER NOT NULL DEFAULT 0,
        monthly_budget_cents  INTEGER,
        personal_data         INTEGER NOT NULL DEFAULT 0,
        withdrawn_at          TEXT,
        created_at            TEXT    NOT NULL,
        created_by            TEXT    NOT NULL,
        UNIQUE (connection_id, model)
      );

      -- Who changed which connection or model, and how. Append-only: the
      -- triggers refuse to rewrite what an admin did.
      CREATE TABLE IF NOT EXISTS model_changes (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        at       TEXT    NOT NULL,
        actor    TEXT    NOT NULL,
        action   TEXT    NOT NULL,
        subject  TEXT    NOT NULL,
        detail   TEXT    NOT NULL            -- JSON, never a key
      );
      CREATE TRIGGER IF NOT EXISTS model_changes_no_update BEFORE UPDATE ON model_changes
        BEGIN SELECT RAISE(ABORT, 'model_changes is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS model_changes_no_delete BEFORE DELETE ON model_changes
        BEGIN SELECT RAISE(ABORT, 'model_changes is append-only'); END;
    `);
      // Spend is derived from the call log, never kept as a running total.
      const cols = new Set((db.prepare('PRAGMA table_info(completions)').all() as { name: string }[]).map((c) => c.name));
      if (!cols.has('approved_model_id')) db.exec('ALTER TABLE completions ADD COLUMN approved_model_id INTEGER');
      if (!cols.has('cost_microcents')) db.exec('ALTER TABLE completions ADD COLUMN cost_microcents INTEGER NOT NULL DEFAULT 0');
      if (!cols.has('caller')) db.exec('ALTER TABLE completions ADD COLUMN caller TEXT');
      if (!cols.has('tool_calls')) db.exec('ALTER TABLE completions ADD COLUMN tool_calls TEXT');
      if (!cols.has('stop_reason')) db.exec('ALTER TABLE completions ADD COLUMN stop_reason TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_completions_model_at ON completions(approved_model_id, created_at)');
    },
  },
  {
    id: 4,
    name: 'model-tiers',
    up(db) {
      // A call may ask for a class instead of a model (server/models.ts);
      // `think` is the switch an Ollama model like Qwen 3.5 needs, which
      // thinks by default and then answers nothing. `routing` records which
      // models a call by class passed over and why.
      const cols = new Set((db.prepare('PRAGMA table_info(approved_models)').all() as { name: string }[]).map((c) => c.name));
      if (!cols.has('tier')) db.exec('ALTER TABLE approved_models ADD COLUMN tier TEXT');
      if (!cols.has('tier_rank')) db.exec('ALTER TABLE approved_models ADD COLUMN tier_rank INTEGER NOT NULL DEFAULT 100');
      if (!cols.has('think')) db.exec('ALTER TABLE approved_models ADD COLUMN think INTEGER');
      const calls = new Set((db.prepare('PRAGMA table_info(completions)').all() as { name: string }[]).map((c) => c.name));
      if (!calls.has('routing')) db.exec('ALTER TABLE completions ADD COLUMN routing TEXT');
    },
  },
  {
    id: 5,
    name: 'content-retention',
    up(db) {
      // server/retention.ts: until when a call's text stays at most, and since
      // when it is gone. What was logged without its text already has none.
      const cols = new Set((db.prepare('PRAGMA table_info(completions)').all() as { name: string }[]).map((c) => c.name));
      if (!cols.has('content_until')) db.exec('ALTER TABLE completions ADD COLUMN content_until TEXT');
      if (!cols.has('content_erased_at')) {
        db.exec(`
          ALTER TABLE completions ADD COLUMN content_erased_at TEXT;
          UPDATE completions SET content_erased_at = created_at WHERE request LIKE '{"content":"not kept"%';
        `);
      }
    },
  },
  {
    id: 6,
    name: 'completions-request-hash',
    up(db) {
      // What a key was first used for (server/idempotency.ts).
      const cols = new Set((db.prepare('PRAGMA table_info(completions)').all() as { name: string }[]).map((c) => c.name));
      if (!cols.has('request_hash')) db.exec('ALTER TABLE completions ADD COLUMN request_hash TEXT');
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
  return db;
}
