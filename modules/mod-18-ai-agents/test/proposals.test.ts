import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDb } from '../server/db.js';
import { approveProposal, createProposal, getProposal, pendingCount, proposalSchema, purgeOldProposals, rejectProposal, type ProposalExecutor } from '../server/proposals.js';

/**
 * Proposals at the row level (invariants 7 and 10): what an agent proposed
 * never changes, a decision is an event, approving carries it out at most
 * once at a time, and retention takes the content but not the record.
 */

let db: Database.Database;
let runId: number;

beforeEach(() => {
  db = openDb(':memory:');
  const t = '2026-12-08T08:00:00Z';
  db.prepare("INSERT INTO agents (owner, definition, created_at, updated_at) VALUES ('ida@acme.test', '{\"title\":\"Post\"}', ?, ?)").run(t, t);
  db.prepare("INSERT INTO executions (agent_id, person, version, schedule, schedule_since, created_at) VALUES (1, 'ida@acme.test', 1, '{\"kind\":\"manual\"}', ?, ?)").run(t, t);
  runId = Number(db.prepare("INSERT INTO runs (execution_id, agent_id, version, person, trigger, created_at) VALUES (1, 1, 1, 'ida@acme.test', 'manual', ?)").run(t).lastInsertRowid);
});

const proposal = () => createProposal(db, { runId, person: 'ida@acme.test', action: 'm365.mail_draft', title: 'Mailentwurf anlegen', arguments: { subject: 'Hallo' } });

describe('proposals', () => {
  it('never change: neither what was proposed nor any decision', () => {
    const id = proposal();
    expect(() => db.prepare("UPDATE proposals SET arguments = '{\"subject\":\"anders\"}' WHERE id = ?").run(id)).toThrow(/never changes/);
    expect(() => db.prepare("UPDATE proposals SET action = 'm365.mail_send' WHERE id = ?").run(id)).toThrow(/never changes/);
    expect(() => db.prepare('DELETE FROM proposals WHERE id = ?').run(id)).toThrow(/never deleted/);
    expect(() => db.prepare("UPDATE proposal_events SET type = 'executed'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM proposal_events').run()).toThrow(/append-only/);
  });

  it('carry out at most once while one approval is on its way', async () => {
    const id = proposal();
    let release!: () => void;
    let calls = 0;
    const slow: ProposalExecutor = {
      execute: () => {
        calls += 1;
        return new Promise((resolve) => (release = () => resolve({ output: '{"draft_id":"d1"}' })));
      },
    };
    const first = approveProposal(db, slow, id, 'ida@acme.test', undefined);
    await expect(approveProposal(db, slow, id, 'ida@acme.test', undefined)).rejects.toMatchObject({ status: 409 });
    release();
    expect((await first).status).toBe('executed');
    expect(calls).toBe(1);
    expect(getProposal(db, id, 'ida@acme.test').events.at(-1)?.detail).toEqual({ result: '{"draft_id":"d1"}' });
  });

  it('belong to their person, and need something that can carry them out', async () => {
    const id = proposal();
    expect(() => getProposal(db, id, 'max@acme.test')).toThrow(/not found/);
    expect(() => rejectProposal(db, id, 'max@acme.test', 'nein')).toThrow(/not found/);
    await expect(approveProposal(db, null, id, 'ida@acme.test', undefined)).rejects.toMatchObject({ status: 503 });
    expect(getProposal(db, id, 'ida@acme.test').status).toBe('proposed');
    await expect(approveProposal(db, { execute: async () => ({ output: '' }) }, id, 'ida@acme.test', ['not', 'an', 'object'])).rejects.toMatchObject({ status: 422 });
  });

  it('decided long ago lose every word, keeping the record', async () => {
    const id = proposal();
    await approveProposal(db, { execute: async () => { throw new Error('Postfach von Frau Huber voll'); } }, id, 'ida@acme.test', undefined);
    await approveProposal(db, { execute: async () => ({ output: 'An huber@kunde.at' }) }, id, 'ida@acme.test', { subject: 'Frau Huber' });
    expect(getProposal(db, id, 'ida@acme.test').events.map((e) => e.detail)).toEqual([
      null, null, { error: 'Postfach von Frau Huber voll' }, { changed: true, arguments: { subject: 'Frau Huber' } }, { result: 'An huber@kunde.at' },
    ]);
    purgeOldProposals(db, 90, Date.now() + 91 * 86_400_000);
    const after = getProposal(db, id, 'ida@acme.test');
    expect(after.events.map((e) => e.type)).toEqual(['proposed', 'approved', 'failed', 'approved', 'executed']);
    expect(JSON.stringify(after)).not.toMatch(/huber/i);
    for (const t of ['proposals', 'proposal_events', 'proposal_contents']) expect(JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all())).not.toMatch(/huber/i);
  });

  it('from before the words had their own table are taken over, and stay append-only', () => {
    const id = proposal();
    const add = db.prepare("INSERT INTO proposal_events (proposal_id, type, detail, actor, at) VALUES (?, ?, ?, 'ida@acme.test', '2026-12-08T08:00:00Z')");
    add.run(id, 'approved', '{"changed":true,"arguments":{"subject":"Frau Huber"}}');
    add.run(id, 'executed', '{"result":"ok"}');
    proposalSchema(db);
    expect(getProposal(db, id, 'ida@acme.test').events.map((e) => e.detail)).toEqual([null, { changed: true, arguments: { subject: 'Frau Huber' } }, { result: 'ok' }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM proposal_events WHERE detail LIKE '%Huber%' OR detail LIKE '%ok%'").get()).toEqual({ n: 0 });
    expect(() => db.prepare("UPDATE proposal_events SET type = 'executed'").run()).toThrow(/append-only/);
  });

  it('expire undecided after the retention days and lose their content, keeping the record', async () => {
    const old = proposal();
    const decided = proposal();
    rejectProposal(db, decided, 'ida@acme.test', 'nein');
    expect(pendingCount(db, 'ida@acme.test')).toBe(1);
    // Counted from when they were made — now, not a fixed date that runs out.
    const later = Date.now() + 91 * 86_400_000;
    expect(purgeOldProposals(db, 90, later)).toBe(2);
    const gone = getProposal(db, old, 'ida@acme.test');
    expect(gone).toMatchObject({ status: 'rejected', reason: 'expired after 90 days', arguments: null, action: 'm365.mail_draft' });
    expect(pendingCount(db, 'ida@acme.test')).toBe(0);
    await expect(approveProposal(db, { execute: async () => ({ output: '' }) }, old, 'ida@acme.test', undefined)).rejects.toMatchObject({ status: 409 });
  });
});
