import type Database from 'better-sqlite3';
import type { AccessLevel } from '@0815software/platform-clients';
import { msg } from '../shared/i18n.js';
import type { InboxItem } from '../shared/summary.js';
import type { People } from './people.js';
import { mayAct } from './inbox.js';
import { businessDate } from './business-date.js';

/**
 * Deadlines in subsidies and funds — who must know, and when
 * (docs/NOTIFICATIONS-PLAN.md, MOD-14). The person responsible for an
 * application is whoever opened it (its `created` event names them). One that
 * names nobody — opened before the person was recorded — is told to `manage`:
 * a deadline without a reader is a grant paid back.
 *
 *  - Waits: their open obligations (reporting, proof of use, call-off) due
 *    within 14 days or overdue, and their drafts whose programme closes for
 *    applications within 14 days. Someone at `manage` also sees everyone's
 *    OVERDUE obligations.
 *  - Notified: 14 and 3 days before a deadline, in the digest; once it has
 *    passed, now, to the responsible person and to the `manage` holders.
 */

const DAY = 86_400_000;
/**
 * The business date `days` after the instant `ms`. Counted on the office's
 * calendar, not UTC's: until 01:00/02:00 the UTC day is still yesterday, and
 * a deadline that passed at midnight was not yet reported as passed.
 */
const day = (ms: number, days = 0) => {
  const today = businessDate(new Date(ms));
  return days === 0 ? today : new Date(Date.parse(`${today}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
};

/** What `created` events carried before they named the person. */
const NOBODY = 'applicant';

/**
 * Who opened each application (its first 'created' event), lower-cased —
 * one grouped query for every deadline in the window, not one per item.
 */
function ownersOf(db: Database.Database, applicationIds: number[]): Map<number, string> {
  const owners = new Map<number, string>();
  if (applicationIds.length === 0) return owners;
  const rows = db
    .prepare(
      `SELECT e.application_id, e.actor FROM application_events e
        WHERE e.id IN (SELECT MIN(id) FROM application_events WHERE type = 'created' AND application_id IN (${applicationIds.map(() => '?').join(',')}) GROUP BY application_id)`,
    )
    .all(...applicationIds) as { application_id: number; actor: string }[];
  for (const r of rows) if (r.actor !== NOBODY) owners.set(r.application_id, r.actor.toLowerCase());
  return owners;
}

interface Due {
  kind: 'obligation' | 'application';
  id: number;
  application_id: number;
  ref: string;
  title: string;
  due: string;
}

function deadlines(db: Database.Database, upTo: string): Due[] {
  const obligations = db
    .prepare(
      `SELECT 'obligation' AS kind, o.id, o.application_id, a.ref, o.title, o.due_date AS due
         FROM obligations o JOIN applications a ON a.id = o.application_id
        WHERE o.done = 0 AND a.status = 'approved' AND o.due_date <= ? ORDER BY o.due_date`,
    )
    .all(upTo) as Due[];
  const drafts = db
    .prepare(
      `SELECT 'application' AS kind, a.id, a.id AS application_id, a.ref, a.title || ' · ' || p.name AS title, p.application_deadline AS due
         FROM applications a JOIN programs p ON p.id = a.program_id
        WHERE a.status = 'draft' AND p.application_deadline IS NOT NULL AND p.application_deadline <= ? ORDER BY p.application_deadline`,
    )
    .all(upTo) as Due[];
  return [...obligations, ...drafts];
}

export function collectInbox(db: Database.Database, person: string, level: AccessLevel, nowMs = Date.now()): { count: number; items: InboxItem[] } {
  const today = day(nowMs);
  const due = deadlines(db, day(nowMs, 14));
  const owners = ownersOf(db, [...new Set(due.map((d) => d.application_id))]);
  const items = due
    .filter((d) => owners.get(d.application_id) === person || (mayAct(level, 'manage') && (d.due < today || !owners.has(d.application_id))))
    .map<InboxItem>((d) => ({
      id: `${d.kind}-${d.id}`,
      kind: 'deadline',
      title: d.kind === 'obligation' ? (d.due < today ? 'A funding obligation is overdue' : 'A funding obligation is due soon') : 'A funding programme closes for applications soon',
      detail: `${d.ref} · ${d.title} · ${d.due}`,
      tone: d.due < today ? 'bad' : 'warn',
      at: d.due,
      href: `/#application?id=${d.application_id}`,
    }));
  return { count: items.length, items };
}

/** Whole sentences: put together from pieces they could not be translated. */
const TITLES = {
  obligation: {
    passed: msg('A funding obligation has passed'),
    3: msg('A funding obligation is at most 3 days away'),
    14: msg('A funding obligation is at most 14 days away'),
  },
  application: {
    passed: msg('A funding programme deadline has passed'),
    3: msg('A funding programme deadline is at most 3 days away'),
    14: msg('A funding programme deadline is at most 14 days away'),
  },
};

export function watchSubsidies(db: Database.Database, people: People, nowMs: number): void {
  const today = day(nowMs);
  const in14 = day(nowMs, 14);
  const in3 = day(nowMs, 3);
  const due = deadlines(db, in14);
  const owners = ownersOf(db, [...new Set(due.map((d) => d.application_id))]);
  for (const d of due) {
    const owner = owners.get(d.application_id) ?? null;
    const titles = TITLES[d.kind];
    const detail = `${d.ref} · ${d.title} · ${d.due}`;
    const href = `/#application?id=${d.application_id}`;
    if (d.due < today) {
      people.notify({
        kind: 'deadline-passed',
        category: 'deadlines',
        urgency: 'now',
        recipients: [owner],
        holders: 'manage',
        title: titles.passed,
        detail,
        href,
        key: `passed:${d.kind}:${d.id}:${d.due}`,
      });
    } else {
      // Ranges, not exact days: a server that was down on the day still tells.
      const near = d.due <= in3 ? 3 : 14;
      people.notify({
        kind: 'deadline-near',
        category: 'deadlines',
        urgency: 'digest',
        recipients: [owner],
        ...(owner === null ? { holders: 'manage' as const } : {}),
        title: titles[near],
        detail,
        href,
        key: `near:${d.kind}:${d.id}:${d.due}:${near}`,
      });
    }
  }
}
