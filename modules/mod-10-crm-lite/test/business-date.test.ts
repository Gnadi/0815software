import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../server/db.js';
import type { People, PersonEvent } from '../server/people.js';
import { listFollowUps } from '../server/activities.js';
import { DEFAULT_BUSINESS_TIMEZONE, setBusinessTimeZone } from '../server/business-date.js';
import { configFromEnv } from '../server/config.js';
import { collectInbox, watchCrm } from '../server/inbox-rules.js';

/**
 * "Today" is the office's day, not the UTC day. At 00:30 in Vienna on 2 Jan
 * UTC still has 1 Jan: a follow-up due 1 Jan read as due today rather than
 * overdue, and the one due 2 Jan was not announced as due.
 */

const T = '2025-12-20T09:00:00Z';

afterEach(() => {
  vi.useRealTimers();
  setBusinessTimeZone(DEFAULT_BUSINESS_TIMEZONE);
});

describe('the business date', () => {
  it('turns follow-ups due and overdue at midnight in the business time zone', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T23:30:00Z')); // 00:30 on 2 Jan in Vienna
    setBusinessTimeZone('Europe/Vienna');
    const db = openDb(':memory:');
    db.prepare("INSERT INTO companies (id, name, created_at) VALUES (1, 'Kunde GmbH', ?)").run(T);
    db.prepare("INSERT INTO deals (id, title, company_id, stage, created_at) VALUES (1, 'Rollout', 1, 'lead', ?)").run(T);
    const insert = db.prepare("INSERT INTO activities (type, subject, deal_id, due_date, done, created_at, owner) VALUES ('call', ?, 1, ?, 0, ?, 'ada@acme.test')");
    insert.run('Yesterday', '2026-01-01', T);
    insert.run('Today', '2026-01-02', T);

    expect(listFollowUps(db).map((f) => [f.subject, f.overdue])).toEqual([['Yesterday', true], ['Today', false]]);
    expect(collectInbox(db, 'ada@acme.test', 'edit').items.map((i) => i.title)).toEqual(['A follow-up of yours is overdue', 'A follow-up of yours is due today']);
    const sent: PersonEvent[] = [];
    const people: People = { enabled: true, notify: (e) => void sent.push(e), flush: async () => {} };
    watchCrm(db, people, Date.now());
    expect(sent.filter((e) => e.kind === 'followup-due').map((e) => e.key)).toEqual(['followup:2:2026-01-02']);
  });

  it('comes from BUSINESS_TIMEZONE, Europe/Berlin when unset, and a zone Intl does not know stops the start', () => {
    expect(configFromEnv({}).businessTimeZone).toBe('Europe/Berlin');
    expect(configFromEnv({ BUSINESS_TIMEZONE: ' Europe/Vienna ' }).businessTimeZone).toBe('Europe/Vienna');
    expect(() => configFromEnv({ BUSINESS_TIMEZONE: 'Europe/Berlinn' })).toThrow(/^BUSINESS_TIMEZONE: /);
  });
});
