import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { addComment, assignTicket, createTicket, dashboard, listTickets, nowIso, ticketDetail } from '../server/tickets.js';
import type { TicketRow } from '../shared/types.js';

/**
 * The queue, the dashboard and the shell summary read every ticket's timeline
 * in two queries rather than three per ticket. The fold must not notice: each
 * row a list returns is exactly the row the ticket's own detail derives, also
 * when a search narrows which timelines are loaded.
 */

const NOW = Date.parse('2026-10-23T14:00:00Z');
let db: Database.Database;

const rowOf = (ref: string): TicketRow => {
  const { body: _b, first_response_at: _f, resolved_at: _r, erased_by: _w, events: _e, allowed_transitions: _a, ratings: _x, ...row } = ticketDetail(db, ref, NOW);
  return row;
};

beforeEach(() => {
  db = openDb(':memory:');
  seed(db);
  // Files on two tickets, so a mix-up between their timelines would show.
  const file = (name: string) => ({ filename: name, contentType: 'text/plain', bytes: Buffer.from(name) });
  const at = nowIso(NOW - 3_600_000);
  const a = createTicket(db, { requesterName: 'Ada', requesterEmail: 'ada@x.example', subject: 'Printer 100%_on fire', body: 'b', priority: 'high', channel: 'web', actor: 'ada@x.example', actorType: 'requester', at, attachments: [file('a.txt')] });
  const b = createTicket(db, { requesterName: 'Bo', requesterEmail: 'bo@x.example', subject: 'Login', body: 'b', priority: 'low', channel: 'email', actor: 'bo@x.example', actorType: 'requester', at, attachments: [file('b.txt')] });
  addComment(db, b, { body: 'see log', visibility: 'public', actor: 'bo@x.example', actorType: 'requester', at, attachments: [file('log.txt')] });
  assignTicket(db, a, 1, 'lead@desk.example', at);
});

describe('lists read the timelines in bulk', () => {
  it('every listed row equals the row its detail derives, in the same order', () => {
    const rows = listTickets(db, {}, NOW);
    expect(rows.length).toBeGreaterThan(5);
    expect(rows).toEqual(rows.map((r) => rowOf(r.ref)));
    expect(rows.some((r) => r.assignee_name !== null)).toBe(true);
  });

  it('a search loads only the matching timelines and still derives them whole', () => {
    const rows = listTickets(db, { search: '100%_on' }, NOW);
    expect(rows.map((r) => r.subject)).toEqual(['Printer 100%_on fire']);
    expect(rows[0]).toEqual(rowOf(rows[0]!.ref));
    expect(rows[0]!.assignee_id).toBe(1);
  });

  it('the dashboard counts what the per-ticket rows say', () => {
    const rows = listTickets(db, {}, NOW).map((r) => rowOf(r.ref));
    const d = dashboard(db, NOW);
    const open = rows.filter((r) => ['new', 'open', 'pending'].includes(r.status));
    expect(d.totals.open).toBe(open.length);
    expect(d.totals.unassigned).toBe(open.filter((r) => r.assignee_id === null).length);
    expect(d.totals.breached).toBe(open.filter((r) => r.sla.first_response.breached || r.sla.resolution.breached).length);
    for (const [status, n] of Object.entries(d.by_status)) expect(rows.filter((r) => r.status === status), status).toHaveLength(n);
  });

  it('reads the timelines of open tickets only: settled ones stay for good', () => {
    // 30 000 tickets, 150 of them open, took 0.6 s a refresh — of every board.
    const before = db.prepare("SELECT COUNT(*) FROM ticket_events WHERE type = 'status_change'").pluck().get() as number;
    expect(before).toBeGreaterThan(0);
    const settled = listTickets(db, {}, NOW).filter((r) => r.status === 'resolved' || r.status === 'closed').map((r) => r.id);
    expect(settled.length).toBeGreaterThan(0);
    const expected = dashboard(db, NOW);
    // Unreadable now: whoever still builds these rows fails.
    db.exec(`DROP TRIGGER ticket_events_only_text_erased; UPDATE ticket_events SET payload = '{"body":' WHERE type = 'comment' AND ticket_id IN (${settled.join(',')})`);
    expect(dashboard(db, NOW)).toEqual(expected);
    expect(() => listTickets(db, {}, NOW)).toThrow();
  });

  it('a ticket\'s files and the queue order are read through an index', () => {
    const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join('\n');
    expect(plan('SELECT * FROM attachments WHERE ticket_id = 1 ORDER BY id')).toMatch(/USING INDEX idx_attachments_ticket/);
    expect(plan('SELECT * FROM tickets ORDER BY created_at DESC, id DESC')).toMatch(/idx_tickets_created/);
  });
});
