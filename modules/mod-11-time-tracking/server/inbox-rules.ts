import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { fill, msg } from '../shared/i18n.js';
import type { InboxItem } from '../shared/summary.js';
import type { LeaveType } from '../shared/types.js';
import type { People } from './people.js';
import { consume } from './watch.js';
import { mayAct } from './inbox.js';
import { businessDate } from './business-date.js';
import { addDays, weekStartOf } from '../shared/time.js';

/**
 * What waits for someone in time tracking, and whom which decision concerns
 * (docs/NOTIFICATIONS-PLAN.md, MOD-11).
 *
 *  - Waits for someone who may decide (`manage`): leave requests, expense
 *    claims and timesheets submitted by OTHERS — nobody decides their own,
 *    which `server/ownership.ts` and `mayDecide` already enforce, so the
 *    inbox does not offer it either.
 *  - Waits for the person themselves: last week's timesheet, still a draft.
 *  - Notified: a request, claim or week handed in goes to the deciders in the
 *    digest; the decision — approved, rejected, paid — goes to the person it
 *    is about, now. The two mail reminders (week not submitted, timer still
 *    running) also reach the phone: each row `reminders.ts` records is one
 *    occasion, and becomes one push.
 */

const emailOf = (db: Database.Database, employeeId: number): string | null =>
  ((db.prepare('SELECT email FROM employees WHERE id = ?').get(employeeId) as { email: string | null } | undefined)?.email ?? null)?.toLowerCase() ?? null;

/** Written out for each kind: a shell and PS-03 are shown the whole line, and only whole texts are translated. */
const LEAVE: Record<LeaveType, { mine: string; of: string }> = {
  vacation: { mine: msg('Vacation · {from} – {to}'), of: msg('{name} · Vacation · {from} – {to}') },
  sick: { mine: msg('Sick leave · {from} – {to}'), of: msg('{name} · Sick leave · {from} – {to}') },
  special: { mine: msg('Special leave · {from} – {to}'), of: msg('{name} · Special leave · {from} – {to}') },
  unpaid: { mine: msg('Unpaid leave · {from} – {to}'), of: msg('{name} · Unpaid leave · {from} – {to}') },
  comp_time: { mine: msg('Time off in lieu · {from} – {to}'), of: msg('{name} · Time off in lieu · {from} – {to}') },
};
const leaveLine = (r: { type: LeaveType; start_date: string; end_date: string; name: string }, whose: 'mine' | 'of'): string =>
  fill(LEAVE[r.type][whose], { name: r.name, from: r.start_date, to: r.end_date });

/** Monday of last week, counted from today where the people work, not in UTC. */
function lastWeekStart(nowMs: number): string {
  return addDays(weekStartOf(businessDate(new Date(nowMs))), -7);
}

export function collectInbox(db: Database.Database, person: string, level: AccessLevel, nowMs = Date.now()): { count: number; items: InboxItem[] } {
  const items: InboxItem[] = [];
  if (mayAct(level, 'manage')) {
    const leave = db
      .prepare(
        `SELECT r.id, r.employee_id, r.type, r.start_date, r.end_date, r.created_at, e.name FROM leave_requests r JOIN employees e ON e.id = r.employee_id
         WHERE r.status = 'requested' AND lower(COALESCE(e.email, '')) != ? ORDER BY r.created_at`,
      )
      .all(person) as { id: number; employee_id: number; type: LeaveType; start_date: string; end_date: string; created_at: string; name: string }[];
    for (const r of leave) {
      items.push({
        id: `leave-${r.id}`,
        kind: 'approval',
        title: 'A leave request waits for your decision',
        detail: leaveLine(r, 'of'),
        tone: 'neutral',
        at: r.created_at,
        href: `/#absences?employee=${r.employee_id}&year=${r.start_date.slice(0, 4)}`,
      });
    }
    const claims = db
      .prepare(
        `SELECT c.id, c.number, c.title, c.submitted_at, e.name FROM expense_claims c JOIN employees e ON e.id = c.employee_id
         WHERE c.status = 'submitted' AND lower(COALESCE(e.email, '')) != ? ORDER BY c.submitted_at`,
      )
      .all(person) as { id: number; number: string; title: string; submitted_at: string; name: string }[];
    for (const c of claims) {
      items.push({ id: `claim-${c.id}`, kind: 'approval', title: 'An expense claim waits for your decision', detail: `${c.number} · ${c.name} · ${c.title}`, tone: 'neutral', at: c.submitted_at, href: `/#expenses?tab=office&claim=${c.id}` });
    }
    const weeks = db
      .prepare(
        `SELECT t.employee_id, t.week_start, t.updated_at, e.name FROM timesheets t JOIN employees e ON e.id = t.employee_id
         WHERE t.status = 'submitted' AND lower(COALESCE(e.email, '')) != ? ORDER BY t.week_start`,
      )
      .all(person) as { employee_id: number; week_start: string; updated_at: string; name: string }[];
    for (const w of weeks) {
      items.push({ id: `week-${w.employee_id}-${w.week_start}`, kind: 'approval', title: 'A timesheet waits for your approval', detail: `${w.name} · week of ${w.week_start}`, tone: 'neutral', at: w.updated_at, href: `/#timesheets?employee=${w.employee_id}&week=${w.week_start}` });
    }
  }
  // My own week, still a draft although it has time on it.
  const me = db.prepare('SELECT id FROM employees WHERE lower(email) = ?').get(person) as { id: number } | undefined;
  if (me) {
    const week = lastWeekStart(nowMs);
    const draft = db
      .prepare(
        `SELECT COUNT(*) AS n FROM time_entries WHERE employee_id = ? AND entry_date >= ? AND entry_date < date(?, '+7 days')
           AND NOT EXISTS (SELECT 1 FROM timesheets WHERE employee_id = ? AND week_start = ? AND status != 'draft')`,
      )
      .get(me.id, week, week, me.id, week) as { n: number };
    if (draft.n > 0) {
      items.push({ id: `my-week-${week}`, kind: 'reminder', title: 'Your last week is not submitted yet', detail: `Week of ${week}`, tone: 'warn', at: week, href: `/#timesheets?employee=${me.id}&week=${week}` });
    }
  }
  return { count: items.length, items };
}

export function watchTime(db: Database.Database, people: People): void {
  consume<{ id: number; request_id: number; type: string; actor: string; note: string | null }>(db, 'leave_events', 'leave_events', (ev) => {
    const r = db
      .prepare('SELECT r.employee_id, r.type, r.start_date, r.end_date, e.name FROM leave_requests r JOIN employees e ON e.id = r.employee_id WHERE r.id = ?')
      .get(ev.request_id) as { employee_id: number; type: LeaveType; start_date: string; end_date: string; name: string };
    if (ev.type === 'requested') {
      people.notify({
        kind: 'leave-requested',
        category: 'approvals',
        urgency: 'digest',
        holders: 'manage',
        recipients: [],
        actor: ev.actor,
        title: 'A leave request waits for your decision',
        detail: leaveLine(r, 'of'),
        href: `/#absences?employee=${r.employee_id}&year=${r.start_date.slice(0, 4)}`,
        key: `leave:${ev.id}`,
      });
      // The person asking never decides it; drop them should they hold manage.
    } else if (ev.type === 'approved' || ev.type === 'rejected') {
      people.notify({
        kind: `leave-${ev.type}`,
        category: 'outcomes',
        urgency: 'now',
        recipients: [emailOf(db, r.employee_id)],
        actor: ev.actor,
        title: ev.type === 'approved' ? 'Your leave request was approved' : 'Your leave request was rejected',
        detail: `${leaveLine(r, 'mine')}${ev.note ? ` · ${ev.note}` : ''}`,
        href: `/#absences?employee=${r.employee_id}&year=${r.start_date.slice(0, 4)}`,
        key: `leave:${ev.id}`,
      });
    } else if (ev.type === 'corrected' || ev.type === 'cancelled' || ev.type === 'certified') {
      // One wording for every kind, and no reason: this may be about sick
      // leave, and it is kept in a service that knows nothing of health data.
      people.notify({
        kind: 'leave-corrected',
        category: 'outcomes',
        urgency: 'now',
        recipients: [emailOf(db, r.employee_id)],
        actor: ev.actor,
        title: 'One of your absences was corrected',
        detail: `From ${r.start_date}`,
        href: `/#absences?employee=${r.employee_id}&year=${r.start_date.slice(0, 4)}`,
        key: `leave:${ev.id}`,
      });
    }
  });

  consume<{ id: number; claim_id: number; type: string; actor: string; note: string | null }>(db, 'expense_claim_events', 'expense_claim_events', (ev) => {
    const c = db
      .prepare('SELECT c.number, c.title, c.employee_id, e.name FROM expense_claims c JOIN employees e ON e.id = c.employee_id WHERE c.id = ?')
      .get(ev.claim_id) as { number: string; title: string; employee_id: number; name: string };
    if (ev.type === 'submitted') {
      people.notify({ kind: 'claim-submitted', category: 'approvals', urgency: 'digest', holders: 'manage', actor: ev.actor, title: 'An expense claim waits for your decision', detail: `${c.number} · ${c.name} · ${c.title}`, href: `/#expenses?tab=office&claim=${ev.claim_id}`, key: `claim:${ev.id}` });
    } else if (ev.type === 'approved' || ev.type === 'rejected' || ev.type === 'paid') {
      const title = ev.type === 'approved' ? 'Your expense claim was approved' : ev.type === 'rejected' ? 'Your expense claim was rejected' : 'Your expenses were paid out';
      people.notify({ kind: `claim-${ev.type}`, category: 'outcomes', urgency: 'now', recipients: [emailOf(db, c.employee_id)], actor: ev.actor, title, detail: `${c.number} · ${c.title}${ev.note ? ` · ${ev.note}` : ''}`, href: `/#expenses?tab=claims&claim=${ev.claim_id}`, key: `claim:${ev.id}` });
    }
  });

  consume<{ id: number; employee_id: number; week_start: string; action: string; actor: string; note: string | null }>(db, 'timesheet_events', 'timesheet_events', (ev) => {
    const name = (db.prepare('SELECT name FROM employees WHERE id = ?').get(ev.employee_id) as { name: string }).name;
    if (ev.action === 'submit') {
      people.notify({ kind: 'week-submitted', category: 'approvals', urgency: 'digest', holders: 'manage', actor: ev.actor, title: 'A timesheet waits for your approval', detail: `${name} · week of ${ev.week_start}`, href: `/#timesheets?employee=${ev.employee_id}&week=${ev.week_start}`, key: `week:${ev.id}` });
    } else {
      people.notify({
        kind: `week-${ev.action}`,
        category: 'outcomes',
        urgency: 'now',
        recipients: [emailOf(db, ev.employee_id)],
        actor: ev.actor,
        title: ev.action === 'approve' ? 'Your timesheet was approved' : 'Your timesheet was sent back',
        detail: ev.note ? `Week of ${ev.week_start} · ${ev.note}` : `Week of ${ev.week_start}`,
        href: `/#timesheets?employee=${ev.employee_id}&week=${ev.week_start}`,
        key: `week:${ev.id}`,
      });
    }
  });

  // Each reminder the mail scheduler recorded is one occasion; the phone hears it once too.
  consume<{ id: number; kind: string; employee_id: number; ref: string; to_address: string }>(db, 'reminders_sent', 'reminders_sent', (r) => {
    people.notify({
      kind: r.kind === 'timer_running' ? 'timer-running' : 'week-not-submitted',
      category: 'reminders',
      urgency: r.kind === 'timer_running' ? 'now' : 'digest',
      recipients: [r.to_address],
      title: r.kind === 'timer_running' ? 'Your timer is still running' : 'Your last week is not submitted yet',
      detail: r.kind === 'timer_running' ? null : `Week of ${r.ref}`,
      href: r.kind === 'timer_running' ? '/#my-area' : `/#timesheets?employee=${r.employee_id}&week=${r.ref}`,
      key: `reminder:${r.id}`,
    });
  });
}
