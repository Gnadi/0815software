import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDb } from '../server/db.js';
import { addComment, assignTicket, changeStatus, createTicket, ticketDetail } from '../server/tickets.js';
import { savePolicy } from '../server/policy.js';
import { DEFAULT_POLICY } from '../server/sla-config.js';
import { collectInbox, watchTickets } from '../server/inbox-rules.js';
import type { People, PersonEvent } from '../server/people.js';

/** MOD-12's notification rules (docs/NOTIFICATIONS-PLAN.md): who hears what, and what waits for whom. */

let db: Database.Database;
let sent: PersonEvent[];
const people: People = { enabled: true, notify: (e) => void sent.push(e), flush: async () => {} };
const NOW = Date.parse('2026-11-09T10:00:00Z');
const at = (min: number) => new Date(NOW + min * 60_000).toISOString();

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("INSERT INTO agents (name, email, created_at) VALUES ('Ada', 'ada@acme.test', ?), ('Bob', 'bob@acme.test', ?)").run(at(-100), at(-100));
  sent = [];
  watchTickets(db, people, NOW); // first read: starts at the end of the log
});

const ticket = (minutesAgo: number, priority: 'urgent' | 'normal' = 'normal') =>
  createTicket(db, { requesterName: 'Kim', requesterEmail: 'kim@customer.test', subject: 'Printer on fire', body: '…', priority, channel: 'web', actor: 'kim@customer.test', actorType: 'requester', at: at(-minutesAgo) });

describe('MOD-12 notifications', () => {
  it('a new ticket nobody holds goes to everyone who may edit, in the digest', () => {
    const ref = ticket(1);
    watchTickets(db, people, NOW);
    expect(sent).toEqual([expect.objectContaining({ kind: 'ticket-new', holders: 'edit', urgency: 'digest', detail: `${ref} · Printer on fire` })]);
  });

  it('an assignment reaches the assignee now — and not the agent who assigned it to themselves', () => {
    const ref = ticket(1);
    assignTicket(db, ref, 1, 'bob@acme.test', at(0));
    assignTicket(db, ref, 2, 'bob@acme.test', at(0));
    watchTickets(db, people, NOW);
    const assigned = sent.filter((e) => e.kind === 'ticket-assigned');
    expect(assigned.map((e) => [e.recipients, e.actor, e.urgency])).toEqual([
      [['ada@acme.test'], 'bob@acme.test', 'now'],
      [['bob@acme.test'], 'bob@acme.test', 'now'], // dropped later by people.ts: the actor is never told
    ]);
  });

  it('a requester’s reply reaches the assignee now', () => {
    const ref = ticket(5);
    assignTicket(db, ref, 1, 'bob@acme.test', at(-1));
    watchTickets(db, people, NOW);
    sent = [];
    addComment(db, ref, { body: 'still burning', visibility: 'public', actor: 'kim@customer.test', actorType: 'requester', at: at(0) });
    watchTickets(db, people, NOW);
    expect(sent.find((e) => e.kind === 'ticket-reply')).toMatchObject({ recipients: ['ada@acme.test'], urgency: 'now', category: 'replies' });
  });

  it('a requester’s reply ends the wait: the clock runs and the ticket waits for its agent again', () => {
    savePolicy(db, { ...DEFAULT_POLICY, pause_on_pending: true }, 'lead@acme.test', at(-600));
    const ref = ticket(300, 'urgent'); // urgent: resolved within 4 hours
    const reply = (min: number) => addComment(db, ref, { body: 'here you are', visibility: 'public', actor: 'kim@customer.test', actorType: 'requester', at: at(min) });
    assignTicket(db, ref, 1, 'bob@acme.test', at(-299));
    changeStatus(db, ref, 'pending', 'ada@acme.test', 'agent', at(-290));
    expect(ticketDetail(db, ref, NOW).sla.resolution.state).toBe('paused');
    expect(collectInbox(db, 'ada@acme.test', 'edit', NOW).count).toBe(0);
    reply(-278);
    const open = ticketDetail(db, ref, NOW);
    expect(open.status).toBe('open');
    expect(open.events.at(-1)!.payload).toEqual({ from: 'pending', to: 'open' });
    expect(open.sla.resolution).toMatchObject({ state: 'breached', due_at: at(-300 + 240 + 12).replace('.000', '') });
    expect(collectInbox(db, 'ada@acme.test', 'edit', NOW).items[0]).toMatchObject({ kind: 'assigned', tone: 'bad' });
  });

  it('a reopened ticket is on the clock again, with what was left', () => {
    const ref = ticket(300, 'urgent');
    assignTicket(db, ref, 1, 'bob@acme.test', at(-299));
    changeStatus(db, ref, 'resolved', 'ada@acme.test', 'agent', at(-200)); // 100 of 240 minutes used
    expect(ticketDetail(db, ref, NOW).sla.resolution.state).toBe('met');
    addComment(db, ref, { body: 'not at all', visibility: 'public', actor: 'kim@customer.test', actorType: 'requester', at: at(-60) });
    const row = ticketDetail(db, ref, NOW);
    expect(row.resolved_at).toBeNull();
    expect(row.sla.resolution).toMatchObject({ met_at: null, state: 'pending', remaining_minutes: 80 });
    expect(ticketDetail(db, ref, NOW + 81 * 60_000).sla.resolution.state).toBe('breached');
    // Resolved again: closing it keeps that, and is no reopening.
    changeStatus(db, ref, 'resolved', 'ada@acme.test', 'agent', at(0));
    changeStatus(db, ref, 'closed', 'ada@acme.test', 'agent', at(5));
    expect(ticketDetail(db, ref, NOW + 60 * 60_000).sla.resolution).toMatchObject({ state: 'met', met_at: at(0).replace('.000', '') });
  });

  it('an SLA about to break is told once, on call; a broken one again, once', () => {
    const ref = ticket(25, 'urgent'); // urgent: first response in 30 minutes
    assignTicket(db, ref, 1, 'bob@acme.test', at(-20));
    watchTickets(db, people, NOW);
    const risk = sent.filter((e) => e.kind === 'sla-at-risk');
    expect(risk.length).toBeGreaterThan(0);
    expect(risk[0]).toMatchObject({ recipients: ['ada@acme.test'], oncall: true, urgency: 'now' });
    // Same key on the next pass: PS-03 keeps it to one notification.
    const keys = new Set(risk.map((e) => e.key));
    sent = [];
    watchTickets(db, people, NOW + 60_000);
    expect(sent.filter((e) => e.kind === 'sla-at-risk').every((e) => keys.has(e.key))).toBe(true);
    sent = [];
    watchTickets(db, people, NOW + 10 * 60_000);
    expect(sent.some((e) => e.kind === 'sla-breached')).toBe(true);
  });
});

describe('MOD-12 inbox', () => {
  it('an agent sees their open tickets; someone who may edit also sees the untaken ones; a viewer only their own', () => {
    const mine = ticket(10);
    const free = ticket(5);
    assignTicket(db, mine, 1, 'bob@acme.test', at(-1));
    expect(collectInbox(db, 'ada@acme.test', 'edit', NOW).items.map((i) => [i.id, i.kind])).toEqual([
      [mine, 'assigned'],
      [free, 'unassigned'],
    ]);
    expect(collectInbox(db, 'ada@acme.test', 'view', NOW).items.map((i) => i.id)).toEqual([mine]);
    expect(collectInbox(db, 'nobody@acme.test', 'view', NOW).count).toBe(0);
  });
});
