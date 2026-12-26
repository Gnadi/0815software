import type Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../server/db.js';
import { eraseRequester } from '../server/erase.js';
import { collectSubject, type SubjectAnswer } from '../server/subject-export.js';
import { subjectRules } from '../server/subject-rows.js';

/** What a requester gets when they ask for their data — beyond what test/subject-export.test.ts holds every module to. */
const AT = '2026-05-01T10:00:00.000Z';
const ADA = 'ada@example.org';
const BOB = 'bob@example.org';

let db: Database.Database;
const ask = (subject: string): SubjectAnswer => collectSubject(db, 'mod-12', subjectRules(), { subject }, AT).answer;
const event = (ticket: number, actor: string, type: 'agent' | 'requester', visibility: 'public' | 'internal', payload: object): number =>
  Number(db.prepare("INSERT INTO ticket_events (ticket_id, type, actor, actor_type, visibility, payload, created_at) VALUES (?, 'comment', ?, ?, ?, ?, ?)").run(ticket, actor, type, visibility, JSON.stringify(payload), AT).lastInsertRowid);
const file = (ticket: number, on: number, name: string): string =>
  `attachments/${db.prepare("INSERT INTO attachments (ticket_id, event_id, filename, content_type, size, sha256, content, created_at) VALUES (?, ?, ?, 'text/plain', 1, '-', ?, ?)").run(ticket, on, name, Buffer.from(name), AT).lastInsertRowid}`;

beforeEach(() => {
  db = openDb(':memory:');
  const ticket = db.prepare("INSERT INTO tickets (ref, requester_name, requester_email, subject, body, created_at) VALUES (?, ?, ?, 'Help', 'Please', ?)");
  ticket.run('TKT-2026-1', 'Ada Example', ADA, AT);
  ticket.run('TKT-2026-2', 'Bob Example', BOB, AT);
});

describe('an internal note', () => {
  it('is listed for a human with its files, and not in the answer', () => {
    const reply = event(1, 'eve@staff.example', 'agent', 'public', { body: 'Dear Ada' });
    const note = event(1, 'eve@staff.example', 'agent', 'internal', { body: 'Bob says she never paid' });
    const sent = file(1, reply, 'manual.txt');
    const kept = file(1, note, 'about-bob.txt');
    const answer = ask(ADA);
    expect(JSON.stringify(answer.sections)).toContain('Dear Ada');
    expect(JSON.stringify(answer)).not.toMatch(/never paid|about-bob|eve@staff/);
    expect(answer.files.map((f) => f.id)).toEqual([sent]);
    expect(answer.check_by_hand).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: 'ticket_events', records: [String(note)], why: expect.stringContaining('an internal note') as string }),
        expect.objectContaining({ table: 'attachments', records: [kept.split('/')[1]] }),
      ]),
    );
  });

  it('kept from their mail on the ticket of somebody else is said, without that ticket', () => {
    const mail = event(2, ADA, 'requester', 'internal', { body: 'Bob owes me, too', other_sender: ADA });
    const answer = ask(ADA);
    expect(answer.sections.filter((s) => s.table === 'ticket_events')).toEqual([expect.objectContaining({ basis: 'done by them' })]);
    expect(JSON.stringify(answer)).not.toMatch(/owes me/);
    expect(answer.check_by_hand).toContainEqual(expect.objectContaining({ table: 'ticket_events', records: [String(mail)], why: expect.stringMatching(/^written by them/) as string }));
  });
});

it('names nobody else a public comment carries in its details', () => {
  event(1, 'eve@staff.example', 'agent', 'public', { body: 'Forwarded', other_sender: BOB });
  const { sections } = ask(ADA);
  expect(JSON.stringify(sections)).toContain('Forwarded');
  expect(JSON.stringify(sections)).not.toContain(BOB);
});

it('after an erasure there is nothing left to answer with', () => {
  event(1, ADA, 'requester', 'public', { body: 'It is me again' });
  db.prepare("INSERT INTO ticket_events (ticket_id, type, actor, actor_type, payload, created_at) VALUES (1, 'status_change', 'eve@staff.example', 'agent', ?, ?)").run(JSON.stringify({ from: 'new', to: 'closed' }), AT);
  eraseRequester(db, ADA, { actor: 'eve@staff.example', at: AT, dryRun: false, copies: false, seenKey: (key) => `erased:${key}` });
  const answer = ask(ADA);
  expect([answer.sections, answer.files, answer.check_by_hand]).toEqual([[], [], []]);
});
