import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServiceError } from '@0815software/platform-clients';
import { openDb } from '../server/db.js';
import { createExternal, type GatewayApi } from '../server/external.js';
import { approveProposal, confirmProposal, createProposal, getProposal, OutcomeUnknown, pendingCount, proposalSchema, purgeOldProposals, recoverProposals, rejectProposal, type ProposalExecutor } from '../server/proposals.js';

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

  it('are approved again from what was sent last, not from the first version', async () => {
    const id = proposal();
    const sent: unknown[] = [];
    const failing: ProposalExecutor = { execute: async (_p, _a, args) => { sent.push(args); throw new Error('Postfach voll'); } };
    await approveProposal(db, failing, id, 'ida@acme.test', undefined);
    const corrected = await approveProposal(db, failing, id, 'ida@acme.test', { subject: 'Korrigiert' });
    expect(corrected.final_arguments).toEqual({ subject: 'Korrigiert' });
    await approveProposal(db, failing, id, 'ida@acme.test', undefined);
    // Back to how it was proposed, and that is what counts from then on.
    await approveProposal(db, failing, id, 'ida@acme.test', { subject: 'Hallo' });
    await approveProposal(db, failing, id, 'ida@acme.test', undefined);
    expect(sent).toEqual([{ subject: 'Hallo' }, { subject: 'Korrigiert' }, { subject: 'Korrigiert' }, { subject: 'Hallo' }, { subject: 'Hallo' }]);
  });

  it('sent without an answer are of unknown outcome: checked, then confirmed or sent again, never blindly', async () => {
    const id = proposal();
    const asked: { key: string; repeat: boolean }[] = [];
    const lost: ProposalExecutor = { execute: async (_p, _a, _args, _ref, once) => { asked.push(once); throw new OutcomeUnknown('No answer from Microsoft 365'); } };
    const first = await approveProposal(db, lost, id, 'ida@acme.test', undefined);
    expect(first).toMatchObject({ status: 'unknown', reason: 'No answer from Microsoft 365' });
    await expect(approveProposal(db, lost, id, 'ida@acme.test', undefined)).rejects.toMatchObject({ status: 409 });
    expect(asked).toHaveLength(1);
    await approveProposal(db, lost, id, 'ida@acme.test', undefined, true);
    // The same key every time, so the gateway can tell a repeat; `repeat` only once its person looked.
    expect(asked.map((a) => a.repeat)).toEqual([false, true]);
    expect(asked[1]!.key).toBe(asked[0]!.key);
    expect(() => confirmProposal(db, id, 'max@acme.test')).toThrow(/not found/);
    expect(confirmProposal(db, id, 'ida@acme.test')).toMatchObject({ status: 'executed', events: expect.arrayContaining([expect.objectContaining({ type: 'executed', actor: 'ida@acme.test' })]) });
    expect(() => confirmProposal(db, id, 'ida@acme.test')).toThrow(/without a known outcome/);

    const other = proposal();
    await approveProposal(db, lost, other, 'ida@acme.test', undefined);
    expect(rejectProposal(db, other, 'ida@acme.test', 'nicht mehr nötig').status).toBe('rejected');
  });

  it('interrupted by a restart while being carried out are of unknown outcome too, not "running" for ever', async () => {
    const id = proposal();
    void approveProposal(db, { execute: () => new Promise(() => undefined) }, id, 'ida@acme.test', undefined);
    expect(getProposal(db, id, 'ida@acme.test').status).toBe('approved');
    expect(recoverProposals(db)).toBe(1);
    expect(getProposal(db, id, 'ida@acme.test')).toMatchObject({ status: 'unknown', reason: expect.stringContaining('restart') });
    expect(recoverProposals(db)).toBe(0);
  });

  it('tell a refusal of the gateway from an answer that never came', async () => {
    let answer: unknown = null;
    const inputs: unknown[] = [];
    const api = {
      gatewayCatalogue: async () => ({ actions: [{ connector_id: 1, action: 'm365.mail_draft', name: 'mail_draft', kind: 'm365_graph', access: 'write', ready: true }] }),
      callAction: async (input: unknown) => { inputs.push(input); throw answer; },
    } as unknown as GatewayApi;
    const external = createExternal(api);
    const outcome = async (err: unknown) => {
      answer = err;
      return external.execute('ida@acme.test', 'm365.mail_draft', {}, 'ref', { key: 'k', repeat: false }).catch((e: unknown) => e instanceof OutcomeUnknown);
    };
    expect(await outcome(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))).toBe(true);
    expect(await outcome(new ServiceError(504, 'No answer', {}))).toBe(true);
    expect(await outcome(new ServiceError(422, 'Validation failed', {}))).toBe(false);
    expect(await outcome(new ServiceError(502, 'The server reported an error', {}))).toBe(false);
    expect(await outcome(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))).toBe(false);
    expect(inputs[0]).toMatchObject({ idempotency_key: 'k', repeat: false, approved_by: 'ida@acme.test' });
  });

  it('from a database that did not know "unknown" are taken over, with their contents and append-only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mod18-proposals-'));
    try {
      const path = join(dir, 'old.db');
      const old = openDb(path);
      const { sql } = old.prepare("SELECT sql FROM sqlite_master WHERE name = 'proposal_events'").get() as { sql: string };
      old.pragma('foreign_keys = OFF');
      old.exec(`DROP TABLE proposal_events; ${sql.replace(", 'unknown'", '')}`);
      const t = '2026-12-08T08:00:00Z';
      old.exec(`INSERT INTO agents (owner, definition, created_at, updated_at) VALUES ('ida@acme.test', '{"title":"Post"}', '${t}', '${t}');
        INSERT INTO executions (agent_id, person, version, schedule, schedule_since, created_at) VALUES (1, 'ida@acme.test', 1, '{"kind":"manual"}', '${t}', '${t}');
        INSERT INTO runs (execution_id, agent_id, version, person, trigger, created_at) VALUES (1, 1, 1, 'ida@acme.test', 'manual', '${t}')`);
      const id = createProposal(old, { runId: 1, person: 'ida@acme.test', action: 'm365.mail_draft', title: 'x', arguments: {} });
      old.exec(`INSERT INTO proposal_events (proposal_id, type, actor, at) VALUES (${id}, 'approved', 'ida@acme.test', '${t}');
        INSERT INTO proposal_contents (event_id, content) VALUES (2, '{"arguments":{"a":1}}')`);
      old.close();
      const db2 = openDb(path);
      expect(recoverProposals(db2)).toBe(1);
      expect(getProposal(db2, id, 'ida@acme.test')).toMatchObject({ status: 'unknown', final_arguments: { a: 1 } });
      expect(() => db2.prepare('DELETE FROM proposal_events').run()).toThrow(/append-only/);
      expect(db2.pragma('foreign_key_check')).toEqual([]);
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
