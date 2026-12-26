/**
 * Five-field cron with a time zone, without a library (CLAUDE.md rule 6).
 *
 *   CRON_TZ=Europe/Vienna 45 7 * * 1-5     → 7:45 Vienna time, Monday to Friday
 *
 * Fields: minute (0-59), hour (0-23), day of month (1-31), month (1-12), day of
 * week (0-7, 0 and 7 are Sunday). Each takes `*`, numbers, `a-b` ranges, `,`
 * lists and `/n` steps. As in every cron since Vixie's, when both day fields
 * are restricted a day matches if EITHER does ("the 1st, and every Monday").
 * Without `CRON_TZ=` the zone is UTC.
 *
 * The time zone is the point. A person says "every weekday at 7:45" and means
 * their clock, which moves an hour twice a year; a schedule stored in UTC
 * would run at 6:45 all summer. So the times are found on the local calendar
 * and converted with `Intl`, which knows the zone's rules:
 *
 *  - A local time that does not exist (02:30 on the night clocks go forward)
 *    is skipped, not moved — the run would otherwise happen at a time nobody
 *    asked for.
 *  - A local time that happens twice (02:30 on the night clocks go back) runs
 *    once, at the first.
 */

import { msg } from '../shared/i18n.js';

export interface Cron {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** Whether the day fields were restricted — decides the "either" rule. */
  daysRestricted: boolean;
  weekdaysRestricted: boolean;
  timeZone: string;
}

export class CronError extends Error {}

function field(raw: string, min: number, max: number, name: string): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new CronError(`${name}: "${part}" is not a number, range, list or step`);
    const step = m[4] === undefined ? 1 : Number(m[4]);
    if (step < 1) throw new CronError(`${name}: a step must be at least 1`);
    let from = min;
    let to = max;
    if (m[1] !== '*') {
      from = Number(m[2]);
      to = m[3] === undefined ? (m[4] === undefined ? from : max) : Number(m[3]);
    }
    if (from < min || to > max || from > to) throw new CronError(`${name}: ${part} is outside ${min}-${max}`);
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

/** True when `zone` is an IANA time zone this runtime knows. */
export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function parseCron(expression: string): Cron {
  let text = expression.trim();
  let timeZone = 'UTC';
  const tz = /^CRON_TZ=(\S+)\s+/.exec(text);
  if (tz) {
    timeZone = tz[1]!;
    if (!isTimeZone(timeZone)) throw new CronError(`unknown time zone ${timeZone}`);
    text = text.slice(tz[0].length);
  }
  const parts = text.split(/\s+/);
  if (parts.length !== 5) throw new CronError('needs five fields: minute hour day-of-month month day-of-week');
  const [mi, h, dom, mon, dow] = parts as [string, string, string, string, string];
  const weekdays = field(dow, 0, 7, msg('day of week'));
  if (weekdays.has(7)) weekdays.add(0);
  weekdays.delete(7);
  return {
    minutes: field(mi, 0, 59, msg('minute')),
    hours: field(h, 0, 23, msg('hour')),
    days: field(dom, 1, 31, msg('day of month')),
    months: field(mon, 1, 12, msg('month')),
    weekdays,
    daysRestricted: dom !== '*',
    weekdaysRestricted: dow !== '*',
    timeZone,
  };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The wall clock in `zone` at an instant. */
function wallClock(ms: number, zone: string): { y: number; mo: number; d: number; h: number; mi: number } {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    formatters.set(zone, f);
  }
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(ms)) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return { y: p.year!, mo: p.month!, d: p.day!, h: p.hour!, mi: p.minute! };
}

/** Minutes the zone is ahead of UTC at an instant. */
function offsetMinutes(ms: number, zone: string): number {
  const w = wallClock(ms, zone);
  return Math.round((Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - Math.floor(ms / 60_000) * 60_000) / 60_000);
}

/**
 * The instant a local wall time happens, or null when it does not exist.
 * Of two (the hour that repeats), the earlier.
 */
function instantOf(y: number, mo: number, d: number, h: number, mi: number, zone: string): number | null {
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  // The two offsets on either side of a change are the only candidates.
  const offsets = new Set([offsetMinutes(naive - 86_400_000, zone), offsetMinutes(naive + 86_400_000, zone), offsetMinutes(naive, zone)]);
  const hits = [...offsets]
    .map((o) => naive - o * 60_000)
    .filter((t) => {
      const w = wallClock(t, zone);
      return w.y === y && w.mo === mo && w.d === d && w.h === h && w.mi === mi;
    })
    .sort((a, b) => a - b);
  return hits[0] ?? null;
}

function dayMatches(cron: Cron, y: number, mo: number, d: number): boolean {
  if (!cron.months.has(mo)) return false;
  const weekday = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  const byDay = cron.days.has(d);
  const byWeekday = cron.weekdays.has(weekday);
  if (cron.daysRestricted && cron.weekdaysRestricted) return byDay || byWeekday;
  return byDay && byWeekday;
}

/** How far ahead to look before deciding an expression never fires (Feb 30th). */
const HORIZON_DAYS = 366 * 5;

/** The first time strictly after `afterMs` the expression fires, or null if it never does. */
export function nextAfter(cron: Cron, afterMs: number): number | null {
  const start = wallClock(afterMs, cron.timeZone);
  const hours = [...cron.hours].sort((a, b) => a - b);
  const minutes = [...cron.minutes].sort((a, b) => a - b);
  for (let i = 0; i <= HORIZON_DAYS; i++) {
    const day = new Date(Date.UTC(start.y, start.mo - 1, start.d + i));
    const y = day.getUTCFullYear();
    const mo = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    if (!dayMatches(cron, y, mo, d)) continue;
    for (const h of hours) {
      for (const mi of minutes) {
        const t = instantOf(y, mo, d, h, mi, cron.timeZone);
        if (t !== null && t > afterMs) return t;
      }
    }
  }
  return null;
}

/**
 * The latest time in (`sinceMs`, `nowMs`] the expression fired, or null.
 * Missed runs are made up ONCE: whoever was away a week gets one run, not
 * five. Walking forward is cheap for any sane schedule; for one that fires
 * every minute and was missed for months, the walk starts a day back.
 */
export function latestDue(cron: Cron, sinceMs: number, nowMs: number): number | null {
  let from = Math.max(sinceMs, nowMs - 86_400_000 * 40);
  let latest: number | null = null;
  for (let i = 0; i < 2000; i++) {
    const next = nextAfter(cron, from);
    if (next === null || next > nowMs) return latest;
    latest = next;
    from = next;
  }
  // Still due after 2000 steps: fires very often. Look only at the last day.
  return latestDue(cron, Math.max(sinceMs, nowMs - 86_400_000), nowMs);
}
