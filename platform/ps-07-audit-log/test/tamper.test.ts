/**
 * The service's headline claim is that the log is tamper-EVIDENT. This suite is
 * the adversarial proof of it: every way a row can be attacked at the SQL
 * level, with the verdict `GET /api/verify` would return.
 *
 * The last two cases are the regression: a chain of per-row hashes proves
 * nothing about events removed from the END of the log — the survivors still
 * chain perfectly. Truncating the tail, and wiping the table outright, both
 * used to verify `{ valid: true }`.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { withTheFile } from './with-the-file.js';
import { pruneForRetention, recordEvent, verifyChain } from '../server/audit.js';
import type { AuthConfig } from '../server/auth.js';
import { serviceCaller } from '../server/callers.js';

const auth: AuthConfig = {
  username: 'admin',
  password: 'test-pass',
  secret: 'test-secret',
  ttlHours: 12,
  secureCookie: false,
  callers: [serviceCaller('test', 'test-service', ['*'])],
};
const START = Date.parse('2026-01-01T00:00:00Z');

let db: Database.Database;

beforeEach(() => {
  db = openDb(':memory:');
  for (let i = 1; i <= 5; i++) {
    recordEvent(db, { actor: `u${i}`, action: 'invoice.issued', resource: `invoice/${i}` }, START + i * 1000);
  }
  expect(verifyChain(db).valid).toBe(true);
});

describe('tamper evidence', () => {
  // These edits land BEFORE the checkpoint the verification in beforeEach
  // left behind, so they are the full pass's to catch.
  it('catches a rewritten event', () => {
    withTheFile(db).prepare("UPDATE audit_events SET actor = 'mallory' WHERE id = 3").run();
    expect(verifyChain(db, { full: true })).toMatchObject({ valid: false, broken_at: 3, broken_kind: 'link' });
  });

  // Every column, read from the table itself: one that falls out of the hash
  // leaves a chain that says "valid" over details somebody changed.
  it('catches a change of any single field of an event', () => {
    recordEvent(db, { actor: 'u6', org: 'acme', action: 'invoice.changed', resource: 'invoice/6', before: { total: 1 }, after: { total: 2 }, metadata: { ip: '192.0.2.1' } }, START + 6000);
    recordEvent(db, { actor: 'u7', action: 'invoice.issued', resource: 'invoice/7' }, START + 7000);
    const columns = (db.prepare("SELECT name FROM pragma_table_info('audit_events')").pluck().all() as string[]).filter(
      // The caller's retry key is no part of what happened; the event says the same with another.
      (c) => c !== 'id' && c !== 'idempotency_key',
    );
    expect(columns.length).toBeGreaterThanOrEqual(10);
    const file = withTheFile(db);
    for (const column of columns) {
      const was = file.prepare(`SELECT ${column} FROM audit_events WHERE id = 6`).pluck().get();
      file.prepare(`UPDATE audit_events SET ${column} = ? WHERE id = 6`).run(`${String(was)} `);
      expect(verifyChain(db, { full: true }).valid, column).toBe(false);
      file.prepare(`UPDATE audit_events SET ${column} = ? WHERE id = 6`).run(was);
      expect(verifyChain(db, { full: true }).valid, `${column}, put back`).toBe(true);
    }
  });

  it('catches an event removed from the middle', () => {
    withTheFile(db).prepare('DELETE FROM audit_events WHERE id = 3').run();
    expect(verifyChain(db, { full: true })).toMatchObject({ valid: false, broken_at: 4, broken_kind: 'link' });
  });

  it('catches reordered events', () => {
    withTheFile(db).prepare('UPDATE audit_events SET id = 99 WHERE id = 2').run();
    expect(verifyChain(db).valid).toBe(false);
  });

  it('verifies routinely only what was appended since the last pass that held', () => {
    expect(verifyChain(db)).toMatchObject({ valid: true, count: 5, checked_from_id: null, full: false });
    recordEvent(db, { actor: 'u6', action: 'invoice.issued', resource: 'invoice/6' }, START + 6000);
    expect(verifyChain(db)).toMatchObject({ valid: true, count: 6, checked_from_id: 6, full: false });
    // A rewrite among the new events is caught by the routine pass itself.
    recordEvent(db, { actor: 'u7', action: 'invoice.issued', resource: 'invoice/7' }, START + 7000);
    withTheFile(db).prepare("UPDATE audit_events SET actor = 'mallory' WHERE id = 7").run();
    expect(verifyChain(db)).toMatchObject({ valid: false, broken_at: 7 });
  });

  it('leaves an edit before the checkpoint to the full pass, and then stops skipping it', () => {
    withTheFile(db).prepare("UPDATE audit_events SET actor = 'mallory' WHERE id = 3").run();
    // The routine pass vouches only for what it walked — nothing, here — and says so.
    expect(verifyChain(db)).toMatchObject({ valid: true, checked_from_id: null, full: false });
    expect(verifyChain(db, { full: true })).toMatchObject({ valid: false, broken_at: 3, checked_from_id: 1, full: true });
    // The failure dropped the checkpoint: the next routine pass walks it all.
    expect(verifyChain(db)).toMatchObject({ valid: false, broken_at: 3, full: true });
  });

  it('catches the checkpoint event itself being rewritten', () => {
    withTheFile(db).prepare("UPDATE audit_events SET hash = 'forged' WHERE id = 5").run();
    expect(verifyChain(db)).toMatchObject({ valid: false, broken_at: 5, broken_kind: 'link' });
  });

  it('catches a truncated tail — the edit that covers the attacker’s tracks', () => {
    withTheFile(db).prepare('DELETE FROM audit_events WHERE id >= 4').run();
    const verdict = verifyChain(db);
    // The three survivors chain flawlessly; only the head marker gives it away.
    expect(verdict).toMatchObject({ valid: false, count: 3, broken_kind: 'truncated' });
  });

  it('catches the whole log being wiped', () => {
    withTheFile(db).prepare('DELETE FROM audit_events').run();
    expect(verifyChain(db)).toMatchObject({ valid: false, count: 0, broken_kind: 'truncated' });
  });

  it('still verifies after legitimate retention pruning', () => {
    // Pruning deletes a PREFIX and re-anchors; the head is untouched.
    const result = pruneForRetention(db, 1, START + 5000 + 3 * 86_400_000);
    expect(result.pruned).toBe(5);
    // Only the record of the prune itself survives.
    expect(verifyChain(db)).toMatchObject({ valid: true, count: 1 });

    // …and the chain keeps going afterwards.
    recordEvent(db, { actor: 'u6', action: 'invoice.issued', resource: 'invoice/6' }, START + 9000);
    expect(verifyChain(db)).toMatchObject({ valid: true, count: 2 });
  });

  it('reports the verdict through GET /api/verify', async () => {
    const app: Express = createApp({ db, auth });
    const token = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body
      .token as string;
    const before = await request(app).get('/api/verify').set({ Authorization: `Bearer ${token}` });
    expect(before.body.valid).toBe(true);

    withTheFile(db).prepare('DELETE FROM audit_events WHERE id >= 4').run();
    const after = await request(app).get('/api/verify').set({ Authorization: `Bearer ${token}` });
    expect(after.body).toMatchObject({ valid: false, broken_kind: 'truncated' });
  });

  it('re-verifies the whole log on ?full=1, at most once a minute', async () => {
    let clock = START + 10_000;
    const app: Express = createApp({ db, auth, now: () => clock });
    const token = (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body
      .token as string;
    const as = { Authorization: `Bearer ${token}` };
    withTheFile(db).prepare("UPDATE audit_events SET actor = 'mallory' WHERE id = 2").run();

    const full = await request(app).get('/api/verify?full=1').set(as).expect(200);
    expect(full.body).toMatchObject({ valid: false, broken_at: 2, full: true });
    const again = await request(app).get('/api/verify?full=1').set(as).expect(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
    clock += 60_000;
    await request(app).get('/api/verify?full=1').set(as).expect(200);
  });
});
