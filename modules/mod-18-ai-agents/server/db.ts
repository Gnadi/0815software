import Database from 'better-sqlite3';
import { eventSchema } from './events.js';
import { allowUnknownOutcome, proposalSchema } from './proposals.js';
import { pauseSchema } from './pauses.js';
import { runFileSchema } from './run-files.js';
import { executionFileSchema } from './execution-files.js';
import { checkSchema } from './checks.js';
import { bringUp } from './schema.js';
import { SCHEMA_VERSION } from './schema-version.js';

/**
 * Open (or create) the database and ensure the schema exists.
 *
 * - **An agent is its versions.** `agents` holds the current definition;
 *   `agent_versions` keeps every one ever saved, because an execution runs
 *   the version its person adopted, not whatever the owner saved last.
 * - **An execution is one person's use of an agent**: their schedule, their
 *   version, run with their rights. A published agent is a template — using it
 *   makes an execution, never a share of someone else's access.
 * - **A run's state is its events.** `run_events` and `run_steps` are only
 *   inserted into (triggers refuse the rest); the status is the newest event,
 *   the cost the sum of the steps. The one exception is the retention purge,
 *   which blanks the CONTENT of old steps (RUN_RETENTION_DAYS) and keeps who,
 *   when, tokens and cost.
 * - **A report never changes.** A new run makes a new report.
 * - **Every write names the person**, never a service account.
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
  allowEventRuns(db);
  allowPausedRuns(db);
  allowUnknownOutcome(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      owner            TEXT    NOT NULL,
      visibility       TEXT    NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'published')),
      version          INTEGER NOT NULL DEFAULT 1,
      definition       TEXT    NOT NULL,            -- JSON AgentDefinition of the current version
      withdrawn_at     TEXT,
      withdrawn_by     TEXT,
      created_at       TEXT    NOT NULL,
      updated_at       TEXT    NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_versions (
      agent_id    INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      version     INTEGER NOT NULL,
      definition  TEXT    NOT NULL,
      created_at  TEXT    NOT NULL,
      created_by  TEXT    NOT NULL,
      PRIMARY KEY (agent_id, version)
    );

    CREATE TABLE IF NOT EXISTS agent_events (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id  INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      type      TEXT    NOT NULL,
      detail    TEXT,
      actor     TEXT    NOT NULL,
      at        TEXT    NOT NULL
    );

    CREATE TABLE IF NOT EXISTS executions (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id        INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      person          TEXT    NOT NULL,
      version         INTEGER NOT NULL,
      schedule        TEXT    NOT NULL,             -- JSON Schedule
      -- When the schedule was last set: a new schedule never makes up runs
      -- from before it existed.
      schedule_since  TEXT    NOT NULL,
      paused          INTEGER NOT NULL DEFAULT 0,
      created_at      TEXT    NOT NULL,
      UNIQUE (agent_id, person)
    );

    CREATE TABLE IF NOT EXISTS runs (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      execution_id   INTEGER NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
      agent_id       INTEGER NOT NULL,
      version        INTEGER NOT NULL,
      person         TEXT    NOT NULL,
      trigger        TEXT    NOT NULL CHECK (trigger IN ('schedule', 'manual', 'trial', 'event')),
      scheduled_for  TEXT,
      created_at     TEXT    NOT NULL
    );
    -- At most one run per (execution, scheduled time): a tick that fires twice,
    -- or two processes ticking, cannot run a schedule twice.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_slot ON runs(execution_id, scheduled_for) WHERE scheduled_for IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_runs_person ON runs(person, id);

    CREATE TABLE IF NOT EXISTS run_events (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id  INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      type    TEXT    NOT NULL CHECK (type IN ('queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled')),
      reason  TEXT,
      actor   TEXT    NOT NULL,
      at      TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_run_events_run ON run_events(run_id, id);

    CREATE TABLE IF NOT EXISTS run_steps (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id             INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      seq                INTEGER NOT NULL,
      kind               TEXT    NOT NULL CHECK (kind IN ('model', 'tool')),
      name               TEXT    NOT NULL,
      input              TEXT,
      output             TEXT,
      prompt_tokens      INTEGER NOT NULL DEFAULT 0,
      completion_tokens  INTEGER NOT NULL DEFAULT 0,
      cost_microcents    INTEGER NOT NULL DEFAULT 0,
      at                 TEXT    NOT NULL,
      UNIQUE (run_id, seq)
    );

    CREATE TABLE IF NOT EXISTS reports (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id       INTEGER NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
      agent_id     INTEGER NOT NULL,
      owner        TEXT    NOT NULL,
      title        TEXT    NOT NULL,
      content      TEXT    NOT NULL,
      visibility   TEXT    NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'people', 'all')),
      shared_with  TEXT    NOT NULL DEFAULT '[]',
      kept         INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT    NOT NULL
    );

    CREATE TABLE IF NOT EXISTS report_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      report_id  INTEGER NOT NULL,
      type       TEXT    NOT NULL,
      detail     TEXT,
      actor      TEXT    NOT NULL,
      at         TEXT    NOT NULL
    );

    CREATE TRIGGER IF NOT EXISTS agent_versions_append_only BEFORE UPDATE ON agent_versions
      BEGIN SELECT RAISE(ABORT, 'agent_versions is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS agent_events_append_only BEFORE UPDATE ON agent_events
      BEGIN SELECT RAISE(ABORT, 'agent_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS run_events_append_only BEFORE UPDATE ON run_events
      BEGIN SELECT RAISE(ABORT, 'run_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS report_events_append_only BEFORE UPDATE ON report_events
      BEGIN SELECT RAISE(ABORT, 'report_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS run_events_no_delete BEFORE DELETE ON run_events
      BEGIN SELECT RAISE(ABORT, 'run_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS run_steps_no_delete BEFORE DELETE ON run_steps
      BEGIN SELECT RAISE(ABORT, 'run_steps is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS agent_versions_no_delete BEFORE DELETE ON agent_versions
      BEGIN SELECT RAISE(ABORT, 'agent_versions is append-only'); END;
    -- Steps change only by losing their content to the retention purge.
    CREATE TRIGGER IF NOT EXISTS run_steps_append_only BEFORE UPDATE ON run_steps
      WHEN NEW.input IS NOT NULL OR NEW.output IS NOT NULL
        OR NEW.seq != OLD.seq OR NEW.kind != OLD.kind OR NEW.name != OLD.name
        OR NEW.prompt_tokens != OLD.prompt_tokens OR NEW.completion_tokens != OLD.completion_tokens
        OR NEW.cost_microcents != OLD.cost_microcents OR NEW.at != OLD.at
      BEGIN SELECT RAISE(ABORT, 'run_steps is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS reports_unchanged BEFORE UPDATE OF title, content, run_id, agent_id, owner, created_at ON reports
      BEGIN SELECT RAISE(ABORT, 'a report never changes'); END;
  `);
  proposalSchema(db);
  eventSchema(db);
  pauseSchema(db);
  runFileSchema(db);
  executionFileSchema(db);
  checkSchema(db);
}

/**
 * A database from before paused runs refuses `type = 'paused'`: run_events
 * is rebuilt with the new CHECK, as allowEventRuns does for runs. Its
 * append-only triggers go with the old table (a DROP fires none) and the
 * schema below puts them back.
 */
function allowPausedRuns(db: Database.Database): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'run_events'").get() as { sql: string } | undefined;
  if (!table || table.sql.includes("'paused'")) return;
  db.transaction(() => {
    db.exec(
      table.sql
        .replace(/^CREATE TABLE "?run_events"?/, 'CREATE TABLE run_events_rebuilt')
        .replace("CHECK (type IN ('queued', 'running', 'succeeded', 'failed', 'cancelled'))", "CHECK (type IN ('queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled'))"),
    );
    db.exec('INSERT INTO run_events_rebuilt SELECT * FROM run_events');
    db.exec('DROP TABLE run_events');
    db.exec('ALTER TABLE run_events_rebuilt RENAME TO run_events');
    const broken = db.pragma('foreign_key_check') as unknown[];
    if (broken.length > 0) throw new Error(`Rebuilding run_events would leave ${broken.length} broken references — the database was not changed`);
  })();
}

/**
 * A database from before event triggers refuses `trigger = 'event'`: its runs
 * table is rebuilt with the new CHECK, rows and ids kept. SQLite's own
 * procedure, with foreign keys OFF (server/schema.ts) — with them on, the DROP would cascade
 * and take every run's events and steps with it. The schema below then puts
 * the indexes and triggers back.
 */
function allowEventRuns(db: Database.Database): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get() as { sql: string } | undefined;
  if (!table || table.sql.includes("'event'")) return;
  db.transaction(() => {
    db.exec(table.sql.replace(/^CREATE TABLE "?runs"?/, 'CREATE TABLE runs_rebuilt').replace("CHECK (trigger IN ('schedule', 'manual', 'trial'))", "CHECK (trigger IN ('schedule', 'manual', 'trial', 'event'))"));
    db.exec('INSERT INTO runs_rebuilt SELECT * FROM runs');
    db.exec('DROP TABLE runs');
    db.exec('ALTER TABLE runs_rebuilt RENAME TO runs');
    const broken = db.pragma('foreign_key_check') as unknown[];
    // Thrown inside the transaction, so the database stays as it was.
    if (broken.length > 0) throw new Error(`Rebuilding runs would leave ${broken.length} broken references — the database was not changed`);
  })();
}
