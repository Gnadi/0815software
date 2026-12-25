import type Database from 'better-sqlite3';
import { addDays, isoWeekday } from '../shared/holidays.js';
import { fmtHoursDot } from '../shared/time.js';
import type { FlexAccount, FlexDay, FlexEntry, FlexKind, FlexMonth, LeaveType, WorkSchedule } from '../shared/types.js';
import { escapeCell } from './csv.js';
import { holidaysOf, maySeeReason, readLeaveSettings, type Viewer } from './leave.js';
import { dailyTarget, leftOn, listSchedules, scheduleOn, worksOn } from './schedules.js';
import { DomainError, nowIso, todayIso } from './tracking.js';

/**
 * Flexitime (Gleitzeit) and overtime — derived from the time recorded here.
 *
 * A day asks for its schedule's target (server/schedules.ts), nothing on days
 * off and holidays. An absence covers the target: vacation, sick, special and
 * unpaid leave credit it, a half day half of it. Comp time (Zeitausgleich)
 * does NOT — it is a day off paid for with the balance, so the day asks for
 * its hours and the balance goes down by them.
 *
 *   balance(d) = ledger rows dated ≤ d + Σ (worked − due) over every day from
 *                the account's start to d
 *
 * Nothing of it is stored: correct an entry, a schedule or a holiday and the
 * balance follows. The ledger (flex_entries) is append-only and holds only
 * what the days cannot say — the balance brought in, corrections, and overtime
 * paid out. Overtime is the balance above the cap in the settings; what
 * happens to it (paid out with its surcharge, or taken as comp time) is a
 * decision, recorded as a payout here, priced by payroll.
 *
 * The account runs to the last day of employment (`left_on`) and stands still
 * after it: nothing is due any more, and the ledger can still settle it.
 *
 * Worked time is every entry, approved week or not: the balance is today's,
 * and the weekly approval still locks what payroll sees.
 */

/** Leave that covers a day's target. Comp time is missing on purpose — see above. */
const CREDITED: readonly LeaveType[] = ['vacation', 'sick', 'special', 'unpaid'];

interface LeaveRow {
  type: LeaveType;
  start_date: string;
  end_date: string;
  half_day: number;
}

function employeeName(db: Database.Database, id: number): string {
  const row = db.prepare('SELECT name FROM employees WHERE id = ?').get(id) as { name: string } | undefined;
  if (!row) throw new DomainError(404, 'Employee not found');
  return row.name;
}

/** The first day with a target: where the account starts. Null: no account. */
export function accountStart(db: Database.Database, employeeId: number): string | null {
  const row = db
    .prepare('SELECT MIN(valid_from) AS start FROM work_schedules_in_force WHERE employee_id = ? AND weekly_minutes IS NOT NULL')
    .get(employeeId) as { start: string | null };
  return row.start;
}

export function monthEnd(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** What a day asks of a person, and what covers it. */
interface DueDay {
  holiday: string | null;
  tracked: boolean;
  target: number;
  credited: number;
  absence: LeaveType | null;
  absence_half: boolean;
}

/** Reads schedules, holidays and leave once; answers for any day from `from` to `to`. */
function dueReader(db: Database.Database, employeeId: number, from: string, to: string): (date: string) => DueDay {
  const schedules = listSchedules(db, employeeId);
  const start = accountStart(db, employeeId);
  const left = leftOn(db, employeeId);
  const holidayYears = new Map<number, Map<string, string>>();
  const holidayOn = (date: string): string | null => {
    const year = Number(date.slice(0, 4));
    if (!holidayYears.has(year)) holidayYears.set(year, holidaysOf(db, year));
    return holidayYears.get(year)!.get(date) ?? null;
  };
  // Only approved leave moves the balance; a request is not yet an absence.
  const leave = db
    .prepare("SELECT type, start_date, end_date, half_day FROM leave_requests WHERE employee_id = ? AND status = 'approved' AND start_date <= ? AND end_date >= ?")
    .all(employeeId, to, from) as LeaveRow[];
  return (date) => {
    const weekday = isoWeekday(date);
    const holiday = holidayOn(date);
    const schedule = scheduleOn(schedules, date);
    const tracked = start !== null && date >= start && (left === null || date <= left) && schedule !== null && schedule.weekly_minutes !== null;
    const target = tracked && !holiday ? dailyTarget(schedule, weekday) : 0;
    // Two on one day are sick leave during vacation: ill is what the person was,
    // and together they cover the day at most once.
    const absences = !holiday && worksOn(schedules, date) ? leave.filter((r) => r.start_date <= date && date <= r.end_date) : [];
    const absent = absences.find((r) => r.type === 'sick') ?? absences[0];
    const halves = absences.reduce((sum, r) => sum + (r.half_day ? 1 : 2), 0);
    const creditedHalves = absences.reduce((sum, r) => sum + (CREDITED.includes(r.type) ? (r.half_day ? 1 : 2) : 0), 0);
    const credited = creditedHalves >= 2 ? target : creditedHalves === 1 ? Math.round(target / 2) : 0;
    return { holiday, tracked, target, credited, absence: absent?.type ?? null, absence_half: halves === 1 };
  };
}

/** Every day from `from` to `to`, with what it asked for and what was worked. */
export function flexDays(db: Database.Database, employeeId: number, from: string, to: string, viewer: Viewer): FlexDay[] {
  employeeName(db, employeeId);
  const { daily_max_minutes: dailyMax } = readLeaveSettings(db);
  const dueOn = dueReader(db, employeeId, from, to);
  const worked = new Map(
    (
      db
        .prepare('SELECT entry_date, SUM(minutes) AS minutes FROM time_entries WHERE employee_id = ? AND entry_date BETWEEN ? AND ? GROUP BY entry_date')
        .all(employeeId, from, to) as { entry_date: string; minutes: number }[]
    ).map((r) => [r.entry_date, r.minutes]),
  );
  const seeReason = maySeeReason(db, viewer.actor, viewer.access, employeeId);

  const days: FlexDay[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const { target, credited, tracked, absence, ...day } = dueOn(date);
    const minutes = worked.get(date) ?? 0;
    days.push({
      ...day,
      date,
      weekday: isoWeekday(date),
      tracked,
      target,
      credited,
      due: target - credited,
      worked: minutes,
      diff: tracked ? minutes - (target - credited) : 0,
      absence: absence && !seeReason ? 'absent' : absence,
      over_max: minutes > dailyMax,
    });
  }
  return days;
}

export function listFlexEntries(db: Database.Database, employeeId: number): FlexEntry[] {
  employeeName(db, employeeId);
  return db.prepare('SELECT * FROM flex_entries WHERE employee_id = ? ORDER BY effective_date, id').all(employeeId) as FlexEntry[];
}

/** The account as of `asOf`: the balance, the cap and floor, and every month since the start. */
export function flexAccount(db: Database.Database, employeeId: number, asOf: string, viewer: Viewer): FlexAccount {
  const name = employeeName(db, employeeId);
  const settings = readLeaveSettings(db);
  const start = accountStart(db, employeeId);
  const ledger = listFlexEntries(db, employeeId).filter((e) => e.effective_date <= asOf);

  const months: FlexMonth[] = [];
  let balance = 0;
  const firstDay = [start, ledger[0]?.effective_date].filter((d): d is string => d !== undefined && d !== null && d <= asOf).sort()[0];
  if (firstDay !== undefined) {
    const days = start !== null && start <= asOf ? flexDays(db, employeeId, start, asOf, viewer) : [];
    // After somebody left, a month is listed only while something was booked.
    const left = leftOn(db, employeeId);
    const lastDay = left !== null && left < asOf ? [left, ledger.at(-1)?.effective_date ?? left].sort()[1]! : asOf;
    for (let month = firstDay.slice(0, 7); month <= lastDay.slice(0, 7); month = addDays(monthEnd(month), 1).slice(0, 7)) {
      const inMonth = days.filter((d) => d.date.startsWith(month));
      const rows = ledger.filter((e) => e.effective_date.startsWith(month));
      const sum = (pick: (d: FlexDay) => number) => inMonth.reduce((acc, d) => acc + pick(d), 0);
      const booked = rows.filter((e) => e.kind !== 'payout').reduce((acc, e) => acc + e.minutes, 0);
      const paidOut = -rows.filter((e) => e.kind === 'payout').reduce((acc, e) => acc + e.minutes, 0);
      const diff = sum((d) => d.diff);
      balance += diff + booked - paidOut;
      months.push({ month, due: sum((d) => (d.tracked ? d.due : 0)), worked: sum((d) => (d.tracked ? d.worked : 0)), diff, booked, paid_out: paidOut, balance_end: balance });
    }
  }
  const cap = settings.flex_cap_minutes;
  const floor = settings.flex_floor_minutes;
  return {
    employee_id: employeeId,
    employee_name: name,
    start,
    as_of: asOf,
    balance,
    cap,
    floor,
    over_cap: cap === null ? 0 : Math.max(0, balance - cap),
    under_floor: floor === null ? 0 : Math.max(0, floor - balance),
    months,
  };
}

export interface FlexOverviewRow {
  employee_id: number;
  employee_name: string;
  balance: number;
  over_cap: number;
  under_floor: number;
  /** Days this month with more work than the daily maximum. */
  days_over_max: number;
  /** The last day of employment: a balance that still stands is to be settled. */
  left_on: string | null;
}

/**
 * `flexAccount`'s balance without its days. The hours worked and the ledger are
 * sums; what was due is each schedule's target times its weekdays, so only the
 * days that differ — holidays and approved leave — are looked at one by one.
 * Walking every day of every account since its start is what the board of the
 * whole company cost, once a minute per open screen.
 *
 * test/flextime.test.ts holds the two to the same figure.
 */
export function flexBalance(db: Database.Database, employeeId: number, asOf: string): number {
  const { booked } = db
    .prepare('SELECT COALESCE(SUM(minutes), 0) AS booked FROM flex_entries WHERE employee_id = ? AND effective_date <= ?')
    .get(employeeId, asOf) as { booked: number };
  const schedules = listSchedules(db, employeeId);
  const left = leftOn(db, employeeId);
  const lastDay = left !== null && left < asOf ? left : asOf;
  let balance = booked;
  // Days that may not ask for their weekday's target: they are walked, and
  // taken out of the count below.
  const special = new Set<string>();
  const leave = db
    .prepare("SELECT start_date, end_date FROM leave_requests WHERE employee_id = ? AND status = 'approved' AND start_date <= ?")
    .all(employeeId, asOf) as { start_date: string; end_date: string }[];
  for (const r of leave) for (let d = r.start_date; d <= r.end_date && d <= asOf; d = addDays(d, 1)) special.add(d);

  schedules.forEach((schedule, i) => {
    if (schedule.weekly_minutes === null || schedule.valid_from > lastDay) return;
    const from = schedule.valid_from;
    const next = schedules[i + 1]?.valid_from;
    const to = next !== undefined && next <= lastDay ? addDays(next, -1) : lastDay;
    const { worked } = db
      .prepare('SELECT COALESCE(SUM(minutes), 0) AS worked FROM time_entries WHERE employee_id = ? AND entry_date BETWEEN ? AND ?')
      .get(employeeId, from, to) as { worked: number };
    balance += worked - weekdayTargets(schedule, from, to);
    for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year += 1) for (const day of holidaysOf(db, year).keys()) special.add(day);
    for (const day of special) if (from <= day && day <= to) balance += dailyTarget(schedule, isoWeekday(day));
  });
  const dueOn = dueReader(db, employeeId, '', asOf);
  for (const day of special) {
    if (day > asOf) continue;
    const { target, credited } = dueOn(day);
    balance -= target - credited;
  }
  return balance;
}

/** What a schedule asks for from `from` to `to`, holidays and leave aside. */
function weekdayTargets(schedule: WorkSchedule, from: string, to: string): number {
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  let sum = Math.floor(days / 7) * schedule.weekly_minutes!;
  for (let i = 0; i < days % 7; i += 1) sum += dailyTarget(schedule, isoWeekday(addDays(from, i)));
  return sum;
}

/** Everyone with an account, as of `asOf` — the manager's view. */
export function flexOverview(db: Database.Database, asOf: string): FlexOverviewRow[] {
  const people = db.prepare('SELECT id, name, left_on FROM employees ORDER BY name').all() as { id: number; name: string; left_on: string | null }[];
  const { flex_cap_minutes: cap, flex_floor_minutes: floor, daily_max_minutes: dailyMax } = readLeaveSettings(db);
  const over = new Map(
    (
      db
        .prepare(
          `SELECT employee_id, COUNT(*) AS n FROM (
             SELECT employee_id FROM time_entries te
              WHERE entry_date BETWEEN ? AND ?
                AND entry_date >= (SELECT MIN(valid_from) FROM work_schedules_in_force s WHERE s.employee_id = te.employee_id AND s.weekly_minutes IS NOT NULL)
              GROUP BY employee_id, entry_date HAVING SUM(minutes) > ?) GROUP BY employee_id`,
        )
        .all(`${asOf.slice(0, 7)}-01`, asOf, dailyMax) as { employee_id: number; n: number }[]
    ).map((r) => [r.employee_id, r.n]),
  );
  const rows: FlexOverviewRow[] = [];
  for (const { id, name, left_on } of people) {
    const start = accountStart(db, id);
    if (start === null || start > asOf) continue;
    const balance = flexBalance(db, id, asOf);
    // Gone and settled: no longer anybody's to look after.
    if (left_on !== null && left_on < asOf && balance === 0) continue;
    rows.push({
      employee_id: id,
      employee_name: name,
      balance,
      over_cap: cap === null ? 0 : Math.max(0, balance - cap),
      under_floor: floor === null ? 0 : Math.max(0, floor - balance),
      days_over_max: over.get(id) ?? 0,
      left_on,
    });
  }
  return rows;
}

/** How many accounts stand above the cap — the shell tile. Without a cap, nobody's is asked for. */
export function accountsOverCap(db: Database.Database, asOf: string): number {
  if (readLeaveSettings(db).flex_cap_minutes === null) return 0;
  return flexOverview(db, asOf).filter((r) => r.over_cap > 0).length;
}

export interface FlexEntryInput {
  kind: FlexKind;
  /** For a payout, the minutes paid out as a positive number; otherwise signed. */
  minutes: number;
  effectiveDate: string;
  note: string | null;
}

export function addFlexEntry(db: Database.Database, employeeId: number, input: FlexEntryInput, actor: string): FlexEntry {
  return db.transaction((): FlexEntry => {
    employeeName(db, employeeId);
    if (accountStart(db, employeeId) === null) {
      throw new DomainError(409, 'This person has no flexitime account — give them a work schedule with weekly hours first');
    }
    let minutes = input.minutes;
    if (input.kind === 'payout') {
      // Only time that is in the account can leave it — also at every payout
      // already booked for a later day: dated back before those, a second one
      // would pay out the hours they took. Days without a payout do not count:
      // the balance dips on every one whose hours are not booked yet.
      const later = db
        .prepare("SELECT DISTINCT effective_date AS date FROM flex_entries WHERE employee_id = ? AND kind = 'payout' AND effective_date > ? ORDER BY effective_date")
        .all(employeeId, input.effectiveDate) as { date: string }[];
      for (const date of [input.effectiveDate, ...later.map((r) => r.date)]) {
        const available = flexBalance(db, employeeId, date);
        if (input.minutes > available) {
          const hours = fmtHoursDot(Math.max(0, available));
          throw new DomainError(409, date === input.effectiveDate ? `Only ${hours} h are in the account on ${date}` : `Only ${hours} h are in the account on ${date}, after the payout booked for that day`);
        }
      }
      minutes = -input.minutes;
    }
    const info = db
      .prepare('INSERT INTO flex_entries (employee_id, kind, minutes, effective_date, note, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(employeeId, input.kind, minutes, input.effectiveDate, input.note, actor, nowIso());
    return db.prepare('SELECT * FROM flex_entries WHERE id = ?').get(info.lastInsertRowid) as FlexEntry;
  })();
}

/**
 * One month for payroll: per person with an account, what was due and worked,
 * overtime paid out, and the balance at the end. Hours are decimal with a dot,
 * the same as the PAYROLL timesheet profile. A month still running is counted
 * up to `today`, so days not yet worked do not show as missing hours.
 */
export function flexMonthCsv(db: Database.Database, month: string, viewer: Viewer, today = todayIso()): string {
  const last = monthEnd(month);
  const asOf = last < today ? last : today;
  const header = ['employee', 'email', 'month', 'due_hours', 'worked_hours', 'difference_hours', 'paid_out_hours', 'balance_hours', 'over_cap_hours'];
  const lines = [header.join(',')];
  const people = db.prepare('SELECT id, name, email FROM employees ORDER BY name').all() as { id: number; name: string; email: string | null }[];
  for (const p of people) {
    const start = accountStart(db, p.id);
    if (start === null || start > asOf || `${month}-01` > asOf) continue;
    const account = flexAccount(db, p.id, asOf, viewer);
    const m = account.months.find((x) => x.month === month);
    if (!m) continue;
    const overCap = account.cap === null ? 0 : Math.max(0, m.balance_end - account.cap);
    lines.push(
      [p.name, p.email ?? '', month, fmtHoursDot(m.due), fmtHoursDot(m.worked), fmtHoursDot(m.diff), fmtHoursDot(m.paid_out), fmtHoursDot(m.balance_end), fmtHoursDot(overCap)]
        .map((cell) => escapeCell(cell, ','))
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}
