import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../server/db.js';
import type { People, PersonEvent } from '../server/people.js';
import { createApplication, getApplicationRow, transitionApplication } from '../server/applications.js';
import { DEFAULT_BUSINESS_TIMEZONE, setBusinessTimeZone } from '../server/business-date.js';
import { configFromEnv } from '../server/config.js';
import { collectInbox, watchSubsidies } from '../server/inbox-rules.js';
import { obligationState } from '../server/reporting-config.js';
import { fmtDaysUntil } from '../src/format.js';

/**
 * "Today" is the office's day, not the UTC day. At 00:30 in Vienna on 2 Jan
 * UTC still has 1 Jan: an obligation due 1 Jan was not yet overdue or
 * reported as passed, and an application submitted then was dated 1 Jan.
 */

const T = '2025-12-20T09:00:00Z';
const NOW = '2026-01-01T23:30:00Z'; // 00:30 on 2 Jan in Vienna
const TZ = process.env.TZ;

afterEach(() => {
  vi.useRealTimers();
  setBusinessTimeZone(DEFAULT_BUSINESS_TIMEZONE);
  if (TZ === undefined) delete process.env.TZ;
  else process.env.TZ = TZ;
});

function fixture() {
  setBusinessTimeZone('Europe/Vienna');
  const db = openDb(':memory:');
  db.prepare("INSERT INTO programs (id, name, funding_body, category, funding_rate, max_grant_cents, created_at) VALUES (1, 'Digital', 'FFG', 'digital', 50, 1000000, ?)").run(T);
  const app = db.prepare(
    "INSERT INTO applications (id, ref, program_id, title, status, eligible_costs_cents, requested_amount_cents, approved_amount_cents, created_at) VALUES (?, ?, 1, 'Shop', ?, 100000, 50000, ?, ?)",
  );
  app.run(1, 'FA-1', 'approved', 50000, T);
  app.run(2, 'FA-2', 'draft', null, T);
  db.prepare("INSERT INTO application_events (application_id, type, to_status, actor, created_at) VALUES (1, 'created', 'draft', 'ada@acme.test', ?)").run(T);
  db.prepare("INSERT INTO obligations (application_id, title, due_date, done, created_at) VALUES (1, 'Proof of use', '2026-01-01', 0, ?)").run(T);
  return db;
}

describe('the business date', () => {
  it('lets a deadline pass at midnight in the business time zone, not at midnight UTC', () => {
    const db = fixture();
    const now = Date.parse(NOW);
    expect(obligationState('2026-01-01', false, now)).toBe('overdue');
    expect(obligationState('2026-01-02', false, now)).toBe('at_risk');
    expect(collectInbox(db, 'ada@acme.test', 'edit', now).items.map((i) => i.title)).toEqual(['A funding obligation is overdue']);
    const sent: PersonEvent[] = [];
    const people: People = { enabled: true, notify: (e) => void sent.push(e), flush: async () => {} };
    watchSubsidies(db, people, now);
    expect(sent.map((e) => e.kind)).toEqual(['deadline-passed']);
  });

  it('dates a submission on the business date', () => {
    const db = fixture();
    transitionApplication(db, 2, { to: 'submitted', actor: 'ada@acme.test', note: null, at: NOW });
    expect(getApplicationRow(db, 2).submission_date).toBe('2026-01-02');
  });

  it('numbers an application in the year of the business date', () => {
    const db = fixture();
    const input = { programId: 1, title: 'New Year', eligibleCostsCents: 100, requestedAmountCents: 50, submissionDate: null, reference: null, notes: null };
    expect(getApplicationRow(db, createApplication(db, { ...input, createdAt: '2026-12-31T23:30:00Z' }, 'ada@acme.test')).ref).toMatch(/^APP-2027-/);
  });

  it('counts the screens\' "in Nd" from the viewer\'s own day', () => {
    process.env.TZ = 'Europe/Vienna';
    expect(fmtDaysUntil('2026-01-02', Date.parse(NOW))).toBe('today');
    expect(fmtDaysUntil('2026-01-01', Date.parse(NOW))).toBe('1d ago');
  });

  it('comes from BUSINESS_TIMEZONE, Europe/Berlin when unset, and a zone Intl does not know stops the start', () => {
    expect(configFromEnv({}).businessTimeZone).toBe('Europe/Berlin');
    expect(configFromEnv({ BUSINESS_TIMEZONE: ' Europe/Vienna ' }).businessTimeZone).toBe('Europe/Vienna');
    expect(() => configFromEnv({ BUSINESS_TIMEZONE: 'Europe/Berlinn' })).toThrow(/^BUSINESS_TIMEZONE: /);
  });
});
