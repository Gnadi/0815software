import { isCalendarDay } from './request-errors.js';
import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { addDays as addDaysIso, isoWeekday, publicHolidays } from '../shared/holidays.js';
import type {
  CalendarDay,
  CalendarRow,
  FieldError,
  LeaveBalance,
  LeaveEntitlement,
  LeaveRequest,
  LeaveSettings,
  LeaveStatus,
  LeaveType,
  ShownLeaveType,
} from '../shared/types.js';
import { assertEmployed, DomainError, nowIso, todayIso } from './tracking.js';
import { employeeOf, isSelf } from './ownership.js';
import { listSchedules, worksOn } from './schedules.js';

/**
 * Absences — leave requests, their approval, and what is left of the year.
 *
 * Next to the time recorded here, because they are the other half of the
 * same question: where was a person's working time. The same people, the
 * same rule for whose rows an editor may write (server/ownership.ts), and the
 * same office that approves a week also decides leave.
 *
 * - **Derived, never stored.** What a request costs is the working days in
 *   its range: the person's work days on each date (server/schedules.ts,
 *   so part-time and a later change of contract both count), minus statutory
 *   holidays (shared/holidays.ts) and the company's extra days. Remaining
 *   leave = the entitlement ledger − approved vacation days. Changing a
 *   holiday or a work pattern re-prices open requests on the next read.
 * - **Sickness interrupts vacation.** Days of sickness proven by a certificate
 *   are not counted as vacation (`creditedSickness`).
 * - **Append-only.** Entitlements are a ledger (allowance, carryover,
 *   corrections); every step of a request is an event with the person.
 * - **Who may do what** is one named function each, below the policy
 *   (`server/access.ts`): `mayActFor` (own, or `manage`) and `mayDecide`
 *   (`manage`, and never one's own request).
 * - **Sick leave is health data.** It is recorded, not requested (approved
 *   as it is entered), and carries no note. Anyone but the person and `manage`
 *   sees EVERY absence as plain "absent", approved ones only, without who
 *   entered or decided it when: whatever set sick leave apart — a word of its
 *   own, no request before it, entered on the first day — would say it.
 */

// ── Settings: the holiday calendar ──────────────────────────────────────

/**
 * The flexitime defaults are a common shape of an Austrian or German flexitime
 * agreement — up to 40 h carried, down to −20 h — not law: the agreement
 * (Gleitzeitvereinbarung, AZG § 4b; Betriebsvereinbarung in Germany) sets
 * them, and the admin enters them here. Ten hours a day is where both laws
 * stop allowing ordinary working time without a reason (AZG §§ 3, 4; ArbZG § 3).
 */
export const DEFAULT_LEAVE_SETTINGS: LeaveSettings = {
  country: 'AT',
  extra_holidays: [],
  flex_cap_minutes: 2400,
  flex_floor_minutes: -1200,
  daily_max_minutes: 600,
};

export function readLeaveSettings(db: Database.Database): LeaveSettings {
  const row = db.prepare('SELECT settings FROM leave_settings WHERE id = 1').get() as { settings: string } | undefined;
  return row ? { ...DEFAULT_LEAVE_SETTINGS, ...(JSON.parse(row.settings) as Partial<LeaveSettings>) } : { ...DEFAULT_LEAVE_SETTINGS };
}

export function leaveSettingsStamp(db: Database.Database): { updated_at: string | null; updated_by: string | null } {
  const row = db.prepare('SELECT updated_at, updated_by FROM leave_settings WHERE id = 1').get() as
    | { updated_at: string; updated_by: string }
    | undefined;
  return { updated_at: row?.updated_at ?? null, updated_by: row?.updated_by ?? null };
}


export function validateLeaveSettings(input: Record<string, unknown>): LeaveSettings {
  const errors: FieldError[] = [];
  const country = input.country ?? 'AT';
  if (country !== 'AT' && country !== 'DE') errors.push({ field: 'country', message: 'country is AT or DE' });
  const raw = input.extra_holidays ?? [];
  const extra: { date: string; name: string }[] = [];
  if (!Array.isArray(raw) || raw.length > 60) errors.push({ field: 'extra_holidays', message: 'extra_holidays is a list of up to 60 days' });
  else {
    raw.forEach((h: { date?: unknown; name?: unknown }, i) => {
      const name = typeof h?.name === 'string' ? h.name.trim() : '';
      if (!isCalendarDay(h?.date)) errors.push({ field: `extra_holidays[${i}].date`, message: 'date must be YYYY-MM-DD' });
      if (name === '' || name.length > 80) errors.push({ field: `extra_holidays[${i}].name`, message: 'name is required (max 80 characters)' });
      if (isCalendarDay(h?.date) && name) extra.push({ date: h.date as string, name });
    });
  }
  // Limits in whole minutes; null switches a cap or floor off.
  const limit = (field: 'flex_cap_minutes' | 'flex_floor_minutes', sign: 1 | -1): number | null => {
    const raw = field in input ? input[field] : DEFAULT_LEAVE_SETTINGS[field];
    if (raw === null) return null;
    if (!Number.isInteger(raw) || (raw as number) * sign < 0 || Math.abs(raw as number) > 100_000) {
      errors.push({ field, message: sign > 0 ? `${field} is a whole number of minutes, zero or more, or null` : `${field} is a whole number of minutes, zero or less, or null` });
      return null;
    }
    return raw as number;
  };
  const cap = limit('flex_cap_minutes', 1);
  const floor = limit('flex_floor_minutes', -1);
  const dailyMax = input.daily_max_minutes ?? DEFAULT_LEAVE_SETTINGS.daily_max_minutes;
  if (!Number.isInteger(dailyMax) || (dailyMax as number) < 60 || (dailyMax as number) > 1440) {
    errors.push({ field: 'daily_max_minutes', message: 'daily_max_minutes is a whole number of minutes from 60 to 1440' });
  }
  if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);
  return {
    country: country as 'AT' | 'DE',
    extra_holidays: extra.sort((a, b) => a.date.localeCompare(b.date)),
    flex_cap_minutes: cap,
    flex_floor_minutes: floor,
    daily_max_minutes: dailyMax as number,
  };
}

export function writeLeaveSettings(db: Database.Database, settings: LeaveSettings, actor: string): void {
  db.prepare(
    `INSERT INTO leave_settings (id, settings, updated_at, updated_by) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  ).run(JSON.stringify(settings), nowIso(), actor);
}

/** Every day off for everyone in a year: statutory plus the company's own. */
export function holidaysOf(db: Database.Database, year: number): Map<string, string> {
  const settings = readLeaveSettings(db);
  const days = new Map<string, string>();
  for (const h of publicHolidays(year, settings.country)) days.set(h.date, h.name);
  for (const h of settings.extra_holidays) if (h.date.startsWith(`${year}-`)) days.set(h.date, h.name);
  return days;
}

// ── What a range costs ──────────────────────────────────────────────────

/** Working days from `start` to `end` for the employee, by the schedule on each day. */
export function workingDays(db: Database.Database, employeeId: number, start: string, end: string, halfDay = false): number {
  return workingDaysWith(listSchedules(db, employeeId), holidaysOf(db, Number(start.slice(0, 4))), start, end, halfDay);
}

/** `workingDays` with the person's schedules and the start year's holidays already read. */
function workingDaysWith(
  schedules: ReturnType<typeof listSchedules>,
  holidays: Map<string, string>,
  start: string,
  end: string,
  halfDay: boolean,
  notCounted: DateRange[] = [],
): number {
  let count = 0;
  for (let day = start; day <= end; day = addDaysIso(day, 1)) {
    if (worksOn(schedules, day) && !holidays.has(day) && !notCounted.some((r) => r.start <= day && day <= r.end)) count += 1;
  }
  return halfDay ? count / 2 : count;
}

interface DateRange {
  start: string;
  end: string;
}

/**
 * The days of sickness that are not counted against vacation, once `manage` has
 * seen the certificate (the `certified` event).
 *
 * Germany: every day the certificate proves (§ 9 BUrlG). Austria: only if the
 * sickness lasted longer than three calendar days (§ 5 Abs. 1 UrlG) — then all
 * of them, counted over sick leave that follows on without a gap. Read on every
 * request, like the holidays: nothing stores what a day was worth.
 */
function creditedSickness(db: Database.Database, employeeId: number): DateRange[] {
  const proven = db
    .prepare(
      `SELECT start_date AS start, end_date AS end FROM leave_requests r
        WHERE employee_id = ? AND type = 'sick' AND status = 'approved' AND half_day = 0
          AND EXISTS (SELECT 1 FROM leave_events WHERE request_id = r.id AND type = 'certified')
        ORDER BY start_date`,
    )
    .all(employeeId) as DateRange[];
  if (readLeaveSettings(db).country !== 'AT') return proven;
  const spells: DateRange[] = [];
  for (const range of proven) {
    const last = spells.at(-1);
    if (last && range.start <= addDaysIso(last.end, 1)) last.end = range.end > last.end ? range.end : last.end;
    else spells.push({ ...range });
  }
  return spells.filter((s) => s.end > addDaysIso(s.start, 2));
}

// ── Who may do what ─────────────────────────────────────────────────────

interface EmployeeStored {
  id: number;
  name: string;
}

function employee(db: Database.Database, id: number): EmployeeStored {
  const row = db.prepare('SELECT id, name FROM employees WHERE id = ?').get(id) as EmployeeStored | undefined;
  if (!row) throw new DomainError(404, 'Employee not found');
  return row;
}

/**
 * May `actor` request or withdraw leave for `employeeId`? Their own, always
 * (the policy already required `edit`); anyone's, with `manage`.
 */
export function mayActFor(db: Database.Database, actor: string, access: AccessLevel, employeeId: number): boolean {
  return access === 'manage' || employeeOf(db, actor) === employeeId;
}

/**
 * May `actor` approve or reject `employeeId`'s request? `manage` — the office
 * that also approves the weeks — and never the person themselves: nobody
 * approves their own leave, whatever their level.
 */
export function mayDecide(db: Database.Database, actor: string, access: AccessLevel, employeeId: number): boolean {
  return access === 'manage' && !isSelf(db, actor, employeeId);
}

/** May `actor` see what kind of absence it is, its notes and how it came about? */
export function maySeeReason(db: Database.Database, actor: string, access: AccessLevel, employeeId: number): boolean {
  return access === 'manage' || employeeOf(db, actor) === employeeId;
}

// ── Requests ────────────────────────────────────────────────────────────

interface RequestStored {
  id: number;
  employee_id: number;
  type: LeaveType;
  start_date: string;
  end_date: string;
  half_day: number;
  note: string | null;
  status: LeaveStatus;
  created_by: string;
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
}

export interface Viewer {
  actor: string;
  access: AccessLevel;
}

function requestRow(db: Database.Database, id: number): RequestStored {
  const row = db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(id) as RequestStored | undefined;
  if (!row) throw new DomainError(404, 'Leave request not found');
  return row;
}

function costOf(db: Database.Database, row: RequestStored): number {
  const credited = row.type === 'vacation' ? creditedSickness(db, row.employee_id) : [];
  return workingDaysWith(listSchedules(db, row.employee_id), holidaysOf(db, Number(row.start_date.slice(0, 4))), row.start_date, row.end_date, row.half_day === 1, credited);
}

function toRequest(db: Database.Database, row: RequestStored, viewer: Viewer, today: string): LeaveRequest {
  return toRequests(db, [{ ...row, employee_name: employee(db, row.employee_id).name }], viewer, today)[0]!;
}

/**
 * Requests as the viewer sees them. Whatever their number: the viewer's own
 * employee id once, each person's schedules and each year's holidays once —
 * `workingDays` per row would read both again for every request. The rules
 * are the named ones above, applied to the id looked up once.
 */
function toRequests(db: Database.Database, rows: (RequestStored & { employee_name: string })[], viewer: Viewer, today: string): LeaveRequest[] {
  const me = employeeOf(db, viewer.actor);
  const manage = viewer.access === 'manage';
  const schedules = new Map<number, ReturnType<typeof listSchedules>>();
  const holidays = new Map<number, Map<string, string>>();
  const credited = new Map<number, DateRange[]>();
  // To a colleague a vacation costs its plain days: one that came out cheaper
  // than its dates would say that the person was ill.
  const cost = (row: RequestStored, masked: boolean): number => {
    const year = Number(row.start_date.slice(0, 4));
    if (!holidays.has(year)) holidays.set(year, holidaysOf(db, year));
    if (!schedules.has(row.employee_id)) schedules.set(row.employee_id, listSchedules(db, row.employee_id));
    const less = row.type === 'vacation' && !masked;
    if (less && !credited.has(row.employee_id)) credited.set(row.employee_id, creditedSickness(db, row.employee_id));
    return workingDaysWith(schedules.get(row.employee_id)!, holidays.get(year)!, row.start_date, row.end_date, row.half_day === 1, less ? credited.get(row.employee_id) : []);
  };
  return rows.map((stored) => {
    // maySeeReason, mayDecide and mayActFor, with `me` resolved once.
    const own = me === stored.employee_id;
    const masked = !(manage || own);
    const row = masked ? asColleaguesSee(db, stored) : stored;
    const certificate = masked ? null : certificateOf(db, row);
    return {
      id: row.id,
      employee_id: row.employee_id,
      employee_name: row.employee_name,
    type: masked ? 'absent' : row.type,
    start_date: row.start_date,
    end_date: row.end_date,
    half_day: row.half_day === 1,
    days: cost(row, masked),
    note: masked ? null : row.note,
    status: row.status,
    created_by: masked ? null : row.created_by,
    created_at: masked ? null : row.created_at,
    decided_by: masked ? null : row.decided_by,
    decided_at: masked ? null : row.decided_at,
    decision_note: masked ? null : row.decision_note,
    can_decide: row.status === 'requested' && manage && !own,
    can_withdraw: withdrawable(row, today) && (manage || own),
    can_correct: row.status === 'approved' && manage && !own,
    certificate,
    can_certify: certificate === 'missing' && manage && !own,
    };
  });
}

/** Where a certificate stands — asked for only where it changes something: sick leave during vacation. */
function certificateOf(db: Database.Database, row: RequestStored): 'missing' | 'seen' | null {
  if (row.type !== 'sick' || row.status !== 'approved' || row.half_day === 1) return null;
  const during = db
    .prepare(`SELECT 1 FROM leave_requests WHERE employee_id = ? AND type = 'vacation' AND status = 'approved' AND start_date <= ? AND end_date >= ?`)
    .get(row.employee_id, row.end_date, row.start_date);
  if (!during) return null;
  return db.prepare("SELECT 1 FROM leave_events WHERE request_id = ? AND type = 'certified'").get(row.id) ? 'seen' : 'missing';
}

/**
 * Only sick leave can lie on top of vacation, so two absences on one day would
 * tell a colleague what the masked type does not. In SQL, of a row `r`: the one
 * that adds no day to the other is left out …
 */
const COVERED = `EXISTS (SELECT 1 FROM leave_requests o WHERE o.employee_id = r.employee_id AND o.status = 'approved' AND o.id <> r.id
  AND o.start_date <= r.start_date AND o.end_date >= r.end_date
  AND ((r.type = 'sick' AND o.type = 'vacation')
    OR (r.type = 'vacation' AND o.type = 'sick' AND (o.start_date < r.start_date OR o.end_date > r.end_date))))`;

/** … and sick leave that runs past the vacation begins or ends where the vacation does. */
function asColleaguesSee<T extends RequestStored>(db: Database.Database, row: T): T {
  if (row.type !== 'sick') return row;
  let { start_date, end_date } = row;
  const vacations = db
    .prepare(`SELECT start_date, end_date FROM leave_requests WHERE employee_id = ? AND type = 'vacation' AND status = 'approved' AND start_date <= ? AND end_date >= ? ORDER BY start_date`)
    .all(row.employee_id, row.end_date, row.start_date) as { start_date: string; end_date: string }[];
  for (const v of vacations) {
    if (v.start_date <= start_date && v.end_date < end_date) start_date = addDaysIso(v.end_date, 1);
    else if (v.end_date >= end_date && v.start_date > start_date) end_date = addDaysIso(v.start_date, -1);
  }
  return { ...row, start_date, end_date };
}

function withdrawable(row: RequestStored, today: string): boolean {
  if (row.status === 'requested') return true;
  // Leave already begun has been taken; it is corrected, not un-done.
  return row.status === 'approved' && row.start_date > today;
}

function event(db: Database.Database, requestId: number, type: string, actor: string, note: string | null): void {
  db.prepare('INSERT INTO leave_events (request_id, type, actor, note, at) VALUES (?, ?, ?, ?, ?)').run(requestId, type, actor, note, nowIso());
}

export interface RequestFilter {
  employeeId?: number;
  status?: LeaveStatus;
  year?: number;
  /** Only requests the viewer may decide on. */
  toDecide?: boolean;
}

/** Every matching request — one person's, for their own overview. */
export function listRequests(db: Database.Database, viewer: Viewer, filter: RequestFilter = {}, today = todayIso()): LeaveRequest[] {
  const { where, params } = requestWhere(db, viewer, filter);
  const rows = db
    .prepare(`SELECT r.*, e.name AS employee_name FROM leave_requests r JOIN employees e ON e.id = r.employee_id ${where} ORDER BY r.start_date DESC, r.id DESC`)
    .all(...params) as (RequestStored & { employee_name: string })[];
  return toRequests(db, rows, viewer, today);
}

/** One page of requests, newest start first. */
export function listRequestsPage(
  db: Database.Database,
  viewer: Viewer,
  filter: RequestFilter,
  page: { limit: number; offset: number },
  today = todayIso(),
): { requests: LeaveRequest[]; total: number } {
  const { where, params } = requestWhere(db, viewer, filter);
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM leave_requests r ${where}`).get(...params) as { total: number };
  const rows = db
    .prepare(
      `SELECT r.*, e.name AS employee_name FROM leave_requests r JOIN employees e ON e.id = r.employee_id ${where}
       ORDER BY r.start_date DESC, r.id DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, page.limit, page.offset) as (RequestStored & { employee_name: string })[];
  return { requests: toRequests(db, rows, viewer, today), total };
}

/**
 * The filter in SQL, so a page and its total are right. "To decide" is
 * `mayDecide` on a requested row: `manage`, and not one's own.
 */
function requestWhere(db: Database.Database, viewer: Viewer, filter: RequestFilter): { where: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  // maySeeReason in SQL: of others, only that they are away. A request that is
  // open, refused or withdrawn is between them and the office — and an absence
  // nobody ever saw as a request would otherwise be sick leave.
  if (viewer.access !== 'manage') {
    clauses.push(`(r.employee_id IS ? OR (r.status = 'approved' AND NOT ${COVERED}))`);
    params.push(employeeOf(db, viewer.actor));
  }
  if (filter.employeeId !== undefined) {
    clauses.push('r.employee_id = ?');
    params.push(filter.employeeId);
  }
  if (filter.status) {
    clauses.push('r.status = ?');
    params.push(filter.status);
  }
  if (filter.year !== undefined) {
    clauses.push('substr(r.start_date, 1, 4) = ?');
    params.push(String(filter.year));
  }
  if (filter.toDecide) {
    if (viewer.access !== 'manage') clauses.push('0');
    clauses.push("r.status = 'requested' AND r.employee_id IS NOT ?");
    params.push(employeeOf(db, viewer.actor));
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

export function getRequest(db: Database.Database, id: number, viewer: Viewer, today = todayIso()): LeaveRequest {
  const row = requestRow(db, id);
  // As in the lists: of a colleague there is only approved leave.
  const hidden = () => row.status !== 'approved' || db.prepare(`SELECT 1 FROM leave_requests r WHERE r.id = ? AND ${COVERED}`).get(id) !== undefined;
  if (!maySeeReason(db, viewer.actor, viewer.access, row.employee_id) && hidden()) throw new DomainError(404, 'Leave request not found');
  return toRequest(db, row, viewer, today);
}

// ── The year's account ──────────────────────────────────────────────────

export function balance(db: Database.Database, employeeId: number, year: number, except?: number): LeaveBalance {
  employee(db, employeeId);
  const entitled = (
    db.prepare('SELECT COALESCE(SUM(days), 0) AS d FROM leave_entitlements WHERE employee_id = ? AND year = ?').get(employeeId, year) as { d: number }
  ).d;
  const vacations = db
    .prepare(
      `SELECT * FROM leave_requests WHERE employee_id = ? AND type = 'vacation' AND status IN ('requested', 'approved')
         AND substr(start_date, 1, 4) = ? AND id IS NOT ?`,
    )
    .all(employeeId, String(year), except ?? null) as RequestStored[];
  const sum = (status: LeaveStatus) => vacations.filter((r) => r.status === status).reduce((acc, r) => acc + costOf(db, r), 0);
  const taken = sum('approved');
  const pending = sum('requested');
  return { employee_id: employeeId, year, entitled, taken, pending, remaining: entitled - taken, free: entitled - taken - pending };
}

export function listEntitlements(db: Database.Database, employeeId: number, year?: number): LeaveEntitlement[] {
  employee(db, employeeId);
  return db
    .prepare(`SELECT * FROM leave_entitlements WHERE employee_id = ? ${year !== undefined ? 'AND year = ?' : ''} ORDER BY year DESC, id`)
    .all(...(year !== undefined ? [employeeId, year] : [employeeId])) as LeaveEntitlement[];
}

export function addEntitlement(
  db: Database.Database,
  employeeId: number,
  input: { year: number; kind: LeaveEntitlement['kind']; days: number; note: string | null },
  actor: string,
): LeaveEntitlement {
  employee(db, employeeId);
  const info = db
    .prepare('INSERT INTO leave_entitlements (employee_id, year, kind, days, note, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(employeeId, input.year, input.kind, input.days, input.note, actor, nowIso());
  return db.prepare('SELECT * FROM leave_entitlements WHERE id = ?').get(info.lastInsertRowid) as LeaveEntitlement;
}

// ── Writing requests ────────────────────────────────────────────────────

export interface RequestInput {
  employeeId: number;
  type: LeaveType;
  startDate: string;
  endDate: string;
  halfDay: boolean;
  note: string | null;
}

/**
 * Request leave — or record sick leave, which is not asked for but reported,
 * and so stands approved as it is entered.
 */
export function createRequest(db: Database.Database, input: RequestInput, viewer: Viewer, today = todayIso()): LeaveRequest {
  return db.transaction((): LeaveRequest => {
    const person = employee(db, input.employeeId);
    if (!mayActFor(db, viewer.actor, viewer.access, input.employeeId)) {
      throw new DomainError(403, employeeOf(db, viewer.actor) === null
        ? `No employee record carries ${viewer.actor} — ask a manager to add your email to it`
        : 'You can only request leave for yourself');
    }
    const errors: FieldError[] = [];
    if (input.startDate > input.endDate) errors.push({ field: 'end_date', message: 'The leave ends before it starts' });
    if (input.startDate.slice(0, 4) !== input.endDate.slice(0, 4)) {
      errors.push({ field: 'end_date', message: 'Split leave at the new year — each year has its own allowance' });
    }
    if (input.halfDay && input.startDate !== input.endDate) errors.push({ field: 'half_day', message: 'A half day is a single day' });
    if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);
    assertEmployed(db, person.id, input.endDate, 'end_date');

    const days = workingDays(db, person.id, input.startDate, input.endDate, input.halfDay);
    if (days === 0) throw new DomainError(422, 'Validation failed', [{ field: 'start_date', message: 'There is no working day in that range' }]);

    const overlap = db
      .prepare(
        `SELECT id, start_date, end_date FROM leave_requests WHERE employee_id = ? AND status IN ('requested', 'approved')
           AND start_date <= ? AND end_date >= ? AND NOT (? = 'sick' AND type = 'vacation')`,
      )
      // Falling ill on vacation is the one overlap there is: the vacation
      // stands, and the proven days come off it (creditedSickness).
      .get(input.employeeId, input.endDate, input.startDate, input.type) as { id: number; start_date: string; end_date: string } | undefined;
    if (overlap) {
      throw new DomainError(409, `${person.name} already has leave from ${overlap.start_date} to ${overlap.end_date} — withdraw it first, or have it corrected if it has begun`);
    }
    if (input.type === 'vacation') {
      const account = balance(db, input.employeeId, Number(input.startDate.slice(0, 4)));
      if (days > account.free) {
        throw new DomainError(422, 'Validation failed', [
          { field: 'end_date', message: `${days} days requested, ${account.free} left in ${account.year} (after pending requests)` },
        ]);
      }
    }

    const sick = input.type === 'sick';
    const at = nowIso();
    const info = db
      .prepare(
        `INSERT INTO leave_requests (employee_id, type, start_date, end_date, half_day, note, status, created_by, created_at, decided_by, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.employeeId, input.type, input.startDate, input.endDate, input.halfDay ? 1 : 0, input.note, sick ? 'approved' : 'requested', viewer.actor, at, sick ? viewer.actor : null, sick ? at : null);
    const id = Number(info.lastInsertRowid);
    event(db, id, sick ? 'recorded' : 'requested', viewer.actor, null);
    return toRequest(db, requestRow(db, id), viewer, today);
  })();
}

export function decideRequest(
  db: Database.Database,
  id: number,
  decision: 'approved' | 'rejected',
  note: string | null,
  viewer: Viewer,
  today = todayIso(),
): LeaveRequest {
  return db.transaction((): LeaveRequest => {
    const row = requestRow(db, id);
    if (employeeOf(db, viewer.actor) === row.employee_id) throw new DomainError(403, 'Nobody decides their own leave');
    if (!mayDecide(db, viewer.actor, viewer.access, row.employee_id)) {
      throw new DomainError(403, 'Leave is decided by someone with manage access');
    }
    if (row.status !== 'requested') throw new DomainError(409, `This request is already ${row.status}`);
    if (decision === 'approved' && row.type === 'vacation') {
      // Re-checked here: another request may have been approved meanwhile.
      const account = balance(db, row.employee_id, Number(row.start_date.slice(0, 4)), row.id);
      const days = costOf(db, row);
      if (days > account.remaining) {
        throw new DomainError(409, `${days} days requested, ${account.remaining} left in ${account.year}`);
      }
    }
    db.prepare('UPDATE leave_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?').run(
      decision,
      viewer.actor,
      nowIso(),
      note,
      id,
    );
    event(db, id, decision, viewer.actor, note);
    return toRequest(db, requestRow(db, id), viewer, today);
  })();
}

export function withdrawRequest(db: Database.Database, id: number, viewer: Viewer, today = todayIso()): LeaveRequest {
  return db.transaction((): LeaveRequest => {
    const row = requestRow(db, id);
    if (!mayActFor(db, viewer.actor, viewer.access, row.employee_id)) throw new DomainError(403, 'You can only withdraw your own leave');
    if (!withdrawable(row, today)) {
      throw new DomainError(409, row.status === 'approved' ? 'This leave has begun — a manager can correct it' : `This request is already ${row.status}`);
    }
    db.prepare("UPDATE leave_requests SET status = 'withdrawn' WHERE id = ?").run(id);
    event(db, id, 'withdrawn', viewer.actor, null);
    return toRequest(db, requestRow(db, id), viewer, today);
  })();
}

/**
 * Correct an approved absence that did not go as entered: the person came back
 * earlier (`endDate`), or was not away at all (null). The request keeps its
 * event history, which says what stood there before, who changed it and why.
 *
 * `manage`, and nobody their own — giving oneself vacation days back is deciding
 * one's own leave. Longer is not a correction but another absence.
 */
export function correctRequest(db: Database.Database, id: number, endDate: string | null, reason: string | null, viewer: Viewer, today = todayIso()): LeaveRequest {
  return db.transaction((): LeaveRequest => {
    const row = decidable(db, id, viewer, 'corrects');
    if (row.status !== 'approved') throw new DomainError(409, `This request is ${row.status} — only an approved absence is corrected`);
    // As for its entry: whatever is written about sick leave would be a diagnosis.
    if (row.type === 'sick' && reason) throw new DomainError(422, 'Validation failed', [{ field: 'note', message: 'Sick leave carries no note — the new dates are enough' }]);
    if (row.type !== 'sick' && !reason) throw new DomainError(422, 'Validation failed', [{ field: 'note', message: 'A correction says why' }]);
    const because = reason ? ` — ${reason}` : '';
    if (endDate === null) {
      db.prepare("UPDATE leave_requests SET status = 'withdrawn' WHERE id = ?").run(id);
      event(db, id, 'cancelled', viewer.actor, `${row.start_date} to ${row.end_date} not taken${because}`);
    } else {
      if (endDate < row.start_date || endDate >= row.end_date) {
        throw new DomainError(422, 'Validation failed', [
          { field: 'end_date', message: row.start_date === row.end_date ? 'A single day can only be cancelled' : `The new last day lies between ${row.start_date} and the day before ${row.end_date}; days after it are a new absence` },
        ]);
      }
      if (workingDays(db, row.employee_id, row.start_date, endDate) === 0) {
        throw new DomainError(422, 'Validation failed', [{ field: 'end_date', message: 'No working day would be left — cancel the absence instead' }]);
      }
      db.prepare('UPDATE leave_requests SET end_date = ? WHERE id = ?').run(endDate, id);
      event(db, id, 'corrected', viewer.actor, `ends ${endDate} instead of ${row.end_date}${because}`);
    }
    return toRequest(db, requestRow(db, id), viewer, today);
  })();
}

/** `manage` has seen the medical certificate: the proven days no longer count as vacation. */
export function certifyRequest(db: Database.Database, id: number, viewer: Viewer, today = todayIso()): LeaveRequest {
  return db.transaction((): LeaveRequest => {
    const row = decidable(db, id, viewer, 'confirms');
    const certificate = certificateOf(db, row);
    if (certificate === null) throw new DomainError(409, 'A certificate matters for whole days of sick leave during approved vacation only');
    if (certificate === 'missing') event(db, id, 'certified', viewer.actor, null);
    return toRequest(db, requestRow(db, id), viewer, today);
  })();
}

/** The request, if the viewer decides about it (`mayDecide`). */
function decidable(db: Database.Database, id: number, viewer: Viewer, verb: 'corrects' | 'confirms'): RequestStored {
  const row = requestRow(db, id);
  if (employeeOf(db, viewer.actor) === row.employee_id) throw new DomainError(403, verb === 'corrects' ? 'Nobody corrects their own leave' : 'Nobody confirms their own leave');
  if (!mayDecide(db, viewer.actor, viewer.access, row.employee_id)) throw new DomainError(403, 'Leave is decided by someone with manage access');
  return row;
}

/** How it came about — for those who may see what it is; "recorded" exists for sick leave only. */
export function requestEvents(db: Database.Database, id: number, viewer: Viewer): { type: string; actor: string; note: string | null; at: string }[] {
  if (!maySeeReason(db, viewer.actor, viewer.access, requestRow(db, id).employee_id)) return [];
  return db.prepare('SELECT type, actor, note, at FROM leave_events WHERE request_id = ? ORDER BY id').all(id) as {
    type: string;
    actor: string;
    note: string | null;
    at: string;
  }[];
}

// ── The team calendar ───────────────────────────────────────────────────

/** A month: its days (with holidays) and every active person's absences in it. */
export function calendar(db: Database.Database, month: string, viewer: Viewer): { days: CalendarDay[]; rows: CalendarRow[] } {
  const first = `${month}-01`;
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const holidays = holidaysOf(db, Number(month.slice(0, 4)));
  const days: CalendarDay[] = [];
  for (let d = first; d <= last; d = addDaysIso(d, 1)) {
    days.push({ date: d, weekday: isoWeekday(d), holiday: holidays.get(d) ?? null });
  }
  const people = db.prepare('SELECT id, name FROM employees WHERE left_on IS NULL OR left_on >= ? ORDER BY name').all(first) as { id: number; name: string }[];
  const me = employeeOf(db, viewer.actor);
  const rows = db
    .prepare(
      `SELECT * FROM leave_requests WHERE status IN ('requested', 'approved') AND start_date <= ? AND end_date >= ? ORDER BY start_date`,
    )
    .all(days.at(-1)!.date, first) as RequestStored[];
  return {
    days,
    rows: people.map((p) => {
      const schedules = listSchedules(db, p.id);
      const absences: CalendarRow['absences'] = [];
      const seesAll = viewer.access === 'manage' || me === p.id;
      // One absence per day; on a day of both, the person was ill rather than on vacation.
      const mine = rows.filter((x) => x.employee_id === p.id);
      const sick = mine.filter((x) => x.type === 'sick' && x.half_day === 0);
      for (const r of mine) {
        if (!seesAll && r.status !== 'approved') continue;
        const shown: ShownLeaveType = seesAll ? r.type : 'absent';
        for (const day of days) {
          if (day.date < r.start_date || day.date > r.end_date) continue;
          if (day.holiday || !worksOn(schedules, day.date)) continue;
          if (r.type === 'vacation' && sick.some((s) => s.start_date <= day.date && day.date <= s.end_date)) continue;
          // Two halves of one day are one absence to a colleague, for the same reason.
          const half = seesAll ? undefined : absences.find((a) => a.date === day.date);
          if (half) half.half = false;
          else absences.push({ date: day.date, type: shown, status: r.status as 'requested' | 'approved', half: r.half_day === 1 });
        }
      }
      // By date, not by row: the order would show where one lies on another.
      absences.sort((a, b) => a.date.localeCompare(b.date));
      return { employee_id: p.id, employee_name: p.name, absences };
    }),
  };
}

/** Who is away on a day (approved only) — for the shell board. */
export function absentOn(db: Database.Database, date: string): number {
  const rows = db
    .prepare("SELECT DISTINCT employee_id FROM leave_requests WHERE status = 'approved' AND start_date <= ? AND end_date >= ?")
    .all(date, date) as { employee_id: number }[];
  if (holidaysOf(db, Number(date.slice(0, 4))).has(date)) return 0;
  return rows.filter((r) => worksOn(listSchedules(db, r.employee_id), date)).length;
}
