import type Database from 'better-sqlite3';
import { nowIso } from './auth.js';
import { DomainError } from './errors.js';
import { PERIODS, type Allocation, type NextNumber, type Period, type SequenceConfig } from '../shared/types.js';

const DEFAULT_FORMAT = '{YYYY}-{seq:0000}';

function isPeriod(v: unknown): v is Period {
  return typeof v === 'string' && (PERIODS as readonly string[]).includes(v);
}

/** The period key the counter resets on, derived from the clock. */
export function periodKey(period: Period, now: number): string {
  if (period === 'none') return '';
  const d = new Date(now);
  const y = String(d.getUTCFullYear());
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  if (period === 'year') return y;
  if (period === 'month') return `${y}-${m}`;
  return `${y}-${m}-${day}`;
}

/** Render a format string with the sequence value and calendar tokens. */
export function formatNumber(format: string, seq: number, now: number): string {
  const d = new Date(now);
  const y = String(d.getUTCFullYear());
  return format
    .replace(/\{seq(?::(0+))?\}/g, (_m, pad: string | undefined) => (pad ? String(seq).padStart(pad.length, '0') : String(seq)))
    .replace(/\{YYYY\}/g, y)
    .replace(/\{YY\}/g, y.slice(-2))
    .replace(/\{MM\}/g, String(d.getUTCMonth() + 1).padStart(2, '0'))
    .replace(/\{DD\}/g, String(d.getUTCDate()).padStart(2, '0'));
}

/** Calendar tokens a period's numbers must carry: each inner list is "one of". */
const PERIOD_TOKENS: Partial<Record<Period, string[][]>> = {
  year: [['{YYYY}', '{YY}']],
  month: [['{YYYY}', '{YY}'], ['{MM}']],
  day: [['{YYYY}', '{YY}'], ['{MM}'], ['{DD}']],
};

interface SeqRow {
  scope: string;
  format: string;
  period: Period;
  created_at: string;
}

export function getConfig(db: Database.Database, scope: string): SequenceConfig | undefined {
  const row = db.prepare('SELECT * FROM sequences WHERE scope = ?').get(scope) as SeqRow | undefined;
  return row ? { scope: row.scope, format: row.format, period: row.period, created_at: row.created_at } : undefined;
}

export function listConfigs(db: Database.Database): SequenceConfig[] {
  return db.prepare('SELECT * FROM sequences ORDER BY scope').all() as SequenceConfig[];
}

/** Configure (or reconfigure) a scope's format and period. */
export function configure(
  db: Database.Database,
  scope: string,
  format: string,
  period: unknown = 'none',
  now = Date.now(),
): SequenceConfig {
  if (!/\{seq(:0+)?\}/.test(format)) {
    throw new DomainError(422, 'Validation failed', [{ field: 'format', message: 'must contain a {seq} token' }]);
  }
  if (!isPeriod(period)) {
    throw new DomainError(422, 'Validation failed', [{ field: 'period', message: `must be one of: ${PERIODS.join(', ')}` }]);
  }
  // A counter that restarts every period only stays unique if the rendered
  // number says which period it is in: `INV-{seq}` reset yearly issues
  // INV-1 again every January.
  const missing = (PERIOD_TOKENS[period] ?? []).filter((alternatives) => !alternatives.some((t) => format.includes(t)));
  if (missing.length > 0) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'format', message: `a reset every ${period} needs ${missing.map((a) => a.join(' or ')).join(' and ')} in the format` },
    ]);
  }
  // Once numbers have been issued, the period is part of what made them
  // unique: going none → year moves the counter to a fresh period key that
  // starts at 1 again, re-issuing numbers that already exist.
  const current = getConfig(db, scope);
  if (current && current.period !== period && db.prepare('SELECT 1 FROM counters WHERE scope = ? LIMIT 1').get(scope)) {
    throw new DomainError(409, `Cannot change the period of "${scope}" once numbers have been issued`);
  }
  db.prepare(
    `INSERT INTO sequences (scope, format, period, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(scope) DO UPDATE SET format = excluded.format, period = excluded.period`,
  ).run(scope, format, period, nowIso(now));
  return getConfig(db, scope)!;
}

export interface NextOptions {
  /** The document's own date: an invoice dated 31 December belongs to that year's numbers, whenever it is numbered. */
  date?: string;
  /** What the caller calls the document. Asked again, it gets the number it already has. */
  key?: string;
  /**
   * The highest number the caller has already given itself in the year of
   * `date` — a module that counted on its own before this service was wired
   * in. The counter goes on after it instead of handing the same out again.
   */
  usedThrough?: number;
  caller?: string;
  now?: number;
}

interface AllocationRow {
  scope: string;
  period_key: string;
  value: number;
  formatted: string;
  doc_key: string | null;
  skipped_from: number | null;
  caller: string;
  allocated_at: string;
}

/**
 * Atomically allocate the next number for a scope. Gapless within the current
 * period; a new period key restarts at 1. Auto-creates a default config for an
 * unknown scope so `next` always works.
 *
 * Over HTTP an answer can get lost after the number was drawn. With a `key`
 * the caller asks again and gets that number, so the loss leaves no gap.
 */
export function next(db: Database.Database, scope: string, opts: NextOptions = {}): NextNumber {
  const now = opts.now ?? Date.now();
  // Noon, so that no time zone turns the document's date into another day.
  const caller = opts.caller ?? 'admin';
  const at = opts.date === undefined ? now : Date.parse(`${opts.date}T12:00:00Z`);
  return db.transaction((): NextNumber => {
    let config = getConfig(db, scope);
    if (!config) config = configure(db, scope, DEFAULT_FORMAT, 'none', now);
    const key = periodKey(config.period, at);
    if (opts.key !== undefined) {
      const had = db.prepare('SELECT * FROM allocations WHERE scope = ? AND caller = ? AND doc_key = ?').get(scope, caller, opts.key) as AllocationRow | undefined;
      if (had) {
        if (had.period_key !== key) {
          throw new DomainError(409, `${had.formatted} was already drawn for this document, dated in ${had.period_key || 'another period'} — date it there to use that number`);
        }
        return { scope, value: had.value, period_key: had.period_key, formatted: had.formatted };
      }
    }
    const last = (db.prepare('SELECT last_seq FROM counters WHERE scope = ? AND period_key = ?').get(scope, key) as { last_seq: number } | undefined)?.last_seq ?? 0;
    // A caller counts per year; for a counter that restarts every month or
    // day its number says nothing about where this one stands.
    const floor = config.period === 'year' || config.period === 'none' ? (opts.usedThrough ?? 0) : 0;
    const seq = Math.max(last, floor) + 1;
    db.prepare(
      `INSERT INTO counters (scope, period_key, last_seq) VALUES (?, ?, ?)
       ON CONFLICT(scope, period_key) DO UPDATE SET last_seq = excluded.last_seq`,
    ).run(scope, key, seq);
    const formatted = formatNumber(config.format, seq, at);
    db.prepare(
      'INSERT INTO allocations (scope, period_key, value, formatted, doc_key, skipped_from, caller, allocated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(scope, key, seq, formatted, opts.key ?? null, floor > last ? last + 1 : null, caller, nowIso(now));
    return { scope, value: seq, period_key: key, formatted };
  })();
}

/** What was given out in a scope, newest first — a gap in the caller's books is explained here. */
export function listAllocations(db: Database.Database, scope: string, page: { limit: number; offset: number }): { allocations: Allocation[]; total: number } {
  const rows = db.prepare('SELECT * FROM allocations WHERE scope = ? ORDER BY id DESC LIMIT ? OFFSET ?').all(scope, page.limit, page.offset) as AllocationRow[];
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM allocations WHERE scope = ?').get(scope) as { n: number };
  return {
    allocations: rows.map((r) => ({
      scope: r.scope,
      value: r.value,
      period_key: r.period_key,
      formatted: r.formatted,
      key: r.doc_key,
      skipped_from: r.skipped_from,
      caller: r.caller,
      allocated_at: r.allocated_at,
    })),
    total: n,
  };
}

/** Read a scope's current value without incrementing (for display/preview). */
export function peek(db: Database.Database, scope: string, now = Date.now()): { scope: string; last_value: number; period_key: string } {
  const config = getConfig(db, scope);
  const key = periodKey(config?.period ?? 'none', now);
  const row = db.prepare('SELECT last_seq FROM counters WHERE scope = ? AND period_key = ?').get(scope, key) as
    | { last_seq: number }
    | undefined;
  return { scope, last_value: row?.last_seq ?? 0, period_key: key };
}
