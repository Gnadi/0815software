import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { nowIso } from './auth.js';
import { PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT } from './errors.js';
import type { AuditEvent, AuditEventInput, ChainVerdict } from '../shared/types.js';

interface EventRow {
  id: number;
  actor: string;
  org: string | null;
  action: string;
  resource: string;
  before_json: string;
  after_json: string;
  metadata: string;
  prev_hash: string | null;
  hash: string;
  recorded_at: string;
  idempotency_key: string | null;
}

/**
 * The tamper-evident hash. Each event's hash covers its own content AND the
 * previous event's hash, so the log forms a chain: altering or removing any
 * past event breaks every hash after it, which `verifyChain` detects.
 */
export function computeHash(
  fields: {
    actor: string;
    org: string | null;
    action: string;
    resource: string;
    before_json: string;
    after_json: string;
    metadata: string;
    recorded_at: string;
  },
  prevHash: string | null,
): string {
  const canonical = [
    prevHash ?? '',
    fields.actor,
    fields.org ?? '',
    fields.action,
    fields.resource,
    fields.before_json,
    fields.after_json,
    fields.metadata,
    fields.recorded_at,
  ].join('\n');
  return createHash('sha256').update(canonical).digest('hex');
}

function mapEvent(row: EventRow): AuditEvent {
  return {
    id: row.id,
    actor: row.actor,
    org: row.org,
    action: row.action,
    resource: row.resource,
    before: JSON.parse(row.before_json),
    after: JSON.parse(row.after_json),
    metadata: JSON.parse(row.metadata) as Record<string, unknown>,
    hash: row.hash,
    prev_hash: row.prev_hash,
    recorded_at: row.recorded_at,
  };
}

/** Append an event, chaining it to the current tail of the log. */
export function recordEvent(db: Database.Database, input: AuditEventInput, now = Date.now()): AuditEvent {
  const recordedAt = nowIso(now);
  const fields = {
    actor: input.actor,
    org: input.org ?? null,
    action: input.action,
    resource: input.resource,
    before_json: JSON.stringify(input.before ?? null),
    after_json: JSON.stringify(input.after ?? null),
    metadata: JSON.stringify(input.metadata ?? {}),
    recorded_at: recordedAt,
  };

  return db.transaction((): AuditEvent => {
    // Idempotent replay: the same key returns the original event untouched.
    if (input.idempotency_key) {
      const existing = findByIdempotencyKey(db, input.idempotency_key);
      if (existing) return existing;
    }
    const tail = db.prepare('SELECT hash FROM audit_events ORDER BY id DESC LIMIT 1').get() as
      | { hash: string }
      | undefined;
    // With no live rows the chain continues from the RETENTION ANCHOR, not from
    // nothing: once retention has pruned every surviving event the table is
    // empty while the chain is not, and starting the next event at `null` links
    // it to a predecessor `verifyChain` does not believe in — leaving the log
    // permanently unverifiable, with nothing left to repair it from.
    const prevHash = tail?.hash ?? getAnchor(db);
    const hash = computeHash(fields, prevHash);
    const info = db
      .prepare(
        `INSERT INTO audit_events
           (actor, org, action, resource, before_json, after_json, metadata, prev_hash, hash, recorded_at, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fields.actor,
        fields.org,
        fields.action,
        fields.resource,
        fields.before_json,
        fields.after_json,
        fields.metadata,
        prevHash,
        hash,
        recordedAt,
        input.idempotency_key ?? null,
      );
    // Same transaction as the INSERT: the marker can never lag the log.
    setHead(db, hash);
    return mapEvent(db.prepare('SELECT * FROM audit_events WHERE id = ?').get(info.lastInsertRowid) as EventRow);
  })();
}

/** Look up a previously recorded event by its idempotency key. */
export function findByIdempotencyKey(db: Database.Database, key: string): AuditEvent | null {
  const row = db.prepare('SELECT * FROM audit_events WHERE idempotency_key = ?').get(key) as EventRow | undefined;
  return row ? mapEvent(row) : null;
}

export interface ListFilter {
  actor?: string;
  resource?: string;
  action?: string;
  org?: string;
  since?: string;
  limit?: number;
  offset?: number;
}

/**
 * One page of events, newest first, with simple equality/`since` filters, and
 * how many match in all — the filters apply before the page is cut.
 */
export function listEvents(
  db: Database.Database,
  filter: ListFilter = {},
): { events: AuditEvent[]; total: number; limit: number; offset: number } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  for (const [col, val] of [
    ['actor', filter.actor],
    ['resource', filter.resource],
    ['action', filter.action],
    ['org', filter.org],
  ] as const) {
    if (val !== undefined) {
      clauses.push(`${col} = ?`);
      params.push(val);
    }
  }
  if (filter.since !== undefined) {
    clauses.push('recorded_at >= ?');
    params.push(filter.since);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  // Clamp defensively: a caller inside the process may pass a limit the route
  // validator never saw, and NaN slips through `Math.min`/`Math.max` unchanged
  // to reach SQLite as an unbindable parameter.
  const requested = filter.limit;
  const limit = Number.isInteger(requested) ? Math.min(Math.max(1, requested as number), PAGE_MAX_LIMIT) : PAGE_DEFAULT_LIMIT;
  const offset = Number.isInteger(filter.offset) ? Math.max(0, filter.offset as number) : 0;
  const rows = db
    .prepare(`SELECT * FROM audit_events ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as EventRow[];
  const { n } = db.prepare(`SELECT COUNT(*) AS n FROM audit_events ${where}`).get(...params) as { n: number };
  return { events: rows.map(mapEvent), total: n, limit, offset };
}

const ANCHOR_KEY = 'retention_anchor';
const HEAD_KEY = 'chain_head';

function getMeta(db: Database.Database, key: string): string | undefined {
  return (db.prepare('SELECT value FROM audit_meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

function setMeta(db: Database.Database, key: string, value: string): void {
  db.prepare('INSERT INTO audit_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

/**
 * The hash the chain is known to end at.
 *
 * A hash chain proves that nothing in the MIDDLE of the log changed: rewrite or
 * remove an event and every hash after it stops matching. It says nothing about
 * events removed from the END — the survivors still form a perfectly valid
 * chain, which is precisely the edit an attacker covering their tracks would
 * make. `DELETE FROM audit_events WHERE id >= n` used to verify clean, and so
 * did wiping the table outright.
 *
 * So the head is recorded separately on every append, and verification checks
 * that the live chain still reaches it. Rewriting this marker as well means
 * recomputing the chain from the anchor — the same work tampering with any
 * other link already costs, which is the bar "tamper-evident" is claiming.
 *
 * Stored as the empty string for "chain is empty and nothing was pruned"
 * (i.e. `null`); ABSENT means a database predating this marker, whose head is
 * unknown and whose truncation therefore cannot be judged.
 */
export function getHead(db: Database.Database): string | null | undefined {
  const raw = getMeta(db, HEAD_KEY);
  if (raw === undefined) return undefined;
  return raw === '' ? null : raw;
}

function setHead(db: Database.Database, hash: string | null): void {
  setMeta(db, HEAD_KEY, hash ?? '');
}

/** The hash the live chain continues from — the last pruned event's hash, or
 *  null when nothing has been pruned. Lets verification survive retention. */
export function getAnchor(db: Database.Database): string | null {
  return getMeta(db, ANCHOR_KEY) ?? null;
}

function setAnchor(db: Database.Database, hash: string): void {
  setMeta(db, ANCHOR_KEY, hash);
}

export interface PruneResult {
  pruned: number;
  /** The anchor the live chain now verifies from (unchanged if nothing pruned). */
  anchor: string | null;
}

/**
 * Retention with integrity: delete events older than `retentionDays` and
 * advance the anchor to the hash of the last pruned event, so `verifyChain`
 * still validates the surviving events.
 *
 * The chain is ordered by `id`, so what gets deleted must be a PREFIX of it —
 * and `recorded_at` is only a proxy for that order. A clock that steps
 * backwards (NTP correction, a restored backup, an injected test clock) makes
 * the two disagree, and deleting by timestamp would then punch a hole in the
 * middle of the chain: every surviving event after the hole fails
 * verification, permanently, with nothing to repair it from. So the cutoff is
 * resolved to an id first, and the delete is expressed on the id: everything
 * BEFORE the first event still inside the window. Not "up to the last one
 * outside it" — a server that booted before NTP and stamped one event 2020
 * would take every fresh event before it along.
 */
export function pruneForRetention(
  db: Database.Database,
  retentionDays: number,
  now = Date.now(),
  actor = 'system:retention',
): PruneResult {
  if (!retentionDays || retentionDays <= 0) return { pruned: 0, anchor: getAnchor(db) };
  const cutoff = nowIso(now - retentionDays * 86_400_000);
  const lastPruned = db
    .prepare(
      `SELECT id, hash FROM audit_events
        WHERE id < COALESCE((SELECT MIN(id) FROM audit_events WHERE recorded_at >= ?), 9223372036854775807)
        ORDER BY id DESC LIMIT 1`,
    )
    .get(cutoff) as { id: number; hash: string } | undefined;
  if (!lastPruned) return { pruned: 0, anchor: getAnchor(db) };
  return db.transaction((): PruneResult => {
    const previousAnchor = getAnchor(db);
    const info = db.prepare('DELETE FROM audit_events WHERE id <= ?').run(lastPruned.id);
    setAnchor(db, lastPruned.hash);
    // The anchor alone makes a prune indistinguishable from a log that simply
    // started later. Writing the prune INTO the chain, in the same
    // transaction, means the surviving log itself says how much went, under
    // which window, and which anchor it replaced.
    recordEvent(
      db,
      {
        actor,
        action: 'audit.pruned',
        resource: 'audit_log',
        metadata: {
          count: info.changes,
          retention_days: retentionDays,
          cutoff,
          previous_anchor: previousAnchor,
          anchor: lastPruned.hash,
        },
      },
      now,
    );
    return { pruned: info.changes, anchor: lastPruned.hash };
  })();
}

const CHECKPOINT_KEY = 'verified_checkpoint';

export interface VerifyOptions {
  /**
   * Walk the whole live log (true) rather than only what was appended since
   * the last pass that held (default). The routine pass is what keeps the
   * metrics gauge and `GET /api/verify` cheap as the log grows; its trade is
   * that an edit BEFORE the checkpoint is caught only by a full pass, so one
   * still has to run now and then (`GET /api/verify?full=1`).
   */
  full?: boolean;
}

/**
 * Recompute the live chain and report the first broken link, if any.
 * Starts from the retention anchor so pruning never breaks verification —
 * or, routinely, from the last verified checkpoint.
 *
 * A break drops the checkpoint: once anything failed, no routine pass may go
 * on vouching for history by skipping it — the next one walks from the start.
 */
export function verifyChain(db: Database.Database, options: VerifyOptions = {}): ChainVerdict {
  const verdict = walkChain(db, options.full === true);
  if (!verdict.valid) setMeta(db, CHECKPOINT_KEY, '');
  return verdict;
}

function walkChain(db: Database.Database, requestedFull: boolean): ChainVerdict {
  const total = (): number => (db.prepare('SELECT COUNT(*) AS n FROM audit_events').get() as { n: number }).n;
  let prevHash: string | null = getAnchor(db);
  let fromId = 0;
  let full = true;

  // Resume after the checkpoint when its event still carries the hash it was
  // vouched for. Gone — retention pruned past it — means a full walk from
  // the anchor, which is what judges a missing tail. Present with another
  // hash means the history behind it was rewritten.
  const raw = requestedFull ? undefined : getMeta(db, CHECKPOINT_KEY);
  const checkpoint = raw ? (JSON.parse(raw) as { id: number; hash: string }) : undefined;
  if (checkpoint !== undefined) {
    const at = db.prepare('SELECT hash FROM audit_events WHERE id = ?').get(checkpoint.id) as { hash: string } | undefined;
    if (at !== undefined && at.hash !== checkpoint.hash) {
      return { valid: false, count: total(), broken_at: checkpoint.id, broken_kind: 'link', checked_from_id: checkpoint.id, full: false };
    }
    if (at !== undefined) {
      prevHash = checkpoint.hash;
      fromId = checkpoint.id;
      full = false;
    }
  }

  // Streamed, not `.all()`: the log only ever grows, and materialising every
  // row at once made one verification cost memory proportional to its age.
  let first: number | null = null;
  let last: { id: number; hash: string } | undefined;
  const rows = db.prepare('SELECT * FROM audit_events WHERE id > ? ORDER BY id').iterate(fromId) as IterableIterator<EventRow>;
  for (const row of rows) {
    first ??= row.id;
    const expected = computeHash(
      {
        actor: row.actor,
        org: row.org,
        action: row.action,
        resource: row.resource,
        before_json: row.before_json,
        after_json: row.after_json,
        metadata: row.metadata,
        recorded_at: row.recorded_at,
      },
      prevHash,
    );
    if (expected !== row.hash || row.prev_hash !== prevHash) {
      rows.return?.();
      // `count` is the size of the log, not how far the walk got.
      return { valid: false, count: total(), broken_at: row.id, broken_kind: 'link', checked_from_id: first, full };
    }
    prevHash = row.hash;
    last = { id: row.id, hash: row.hash };
  }
  const count = total();
  // Every link holds — but do the links still reach the head that was recorded
  // when the last event was appended? If not, the log was cut off at the end.
  const head = getHead(db);
  if (head !== undefined && head !== prevHash) {
    return { valid: false, count, broken_kind: 'truncated', checked_from_id: first, full };
  }
  if (last !== undefined) setMeta(db, CHECKPOINT_KEY, JSON.stringify(last));
  return { valid: true, count, checked_from_id: first, full };
}
