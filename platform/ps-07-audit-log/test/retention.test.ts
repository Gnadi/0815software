import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import Database from 'better-sqlite3';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { withTheFile } from './with-the-file.js';
import { pruneForRetention, verifyChain } from '../server/audit.js';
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
const svc = { 'X-Service-Token': 'test-service' };
const as = (t: string) => ({ Authorization: `Bearer ${t}` });

let db: Database.Database;
let app: Express;
let clock: number;

const DAY = 86_400_000;

async function token(): Promise<string> {
  return (await request(app).post('/api/login').send({ username: 'admin', password: 'test-pass' })).body.token as string;
}
async function record(action: string): Promise<void> {
  await request(app).post('/api/events').set(svc).send({ actor: 'user:1', action, resource: 'r' }).expect(201);
}

beforeEach(() => {
  db = openDb(':memory:');
  clock = Date.parse('2026-01-01T00:00:00Z');
  app = createApp({ db, auth, now: () => clock });
});

describe('retention with chain integrity', () => {
  it('keeps fresh events when one was stamped by a clock that was years behind', async () => {
    await record('a');
    clock += 10 * DAY;
    await record('b');
    // The server rebooted without a network: 2020 until NTP answered.
    const right = clock;
    clock = Date.parse('2020-01-01T00:00:00Z');
    await record('stamped 2020');
    clock = right + DAY;
    await record('c');
    expect(pruneForRetention(db, 365, clock)).toMatchObject({ pruned: 0 });
    expect(pruneForRetention(db, 5, clock)).toMatchObject({ pruned: 1 });
    expect(verifyChain(db, { full: true }).valid).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action IN ('b', 'c')").get()).toEqual({ n: 2 });
  });

  it('prunes old events, advances the anchor, and still verifies', async () => {
    // Three events, ten days apart: a@day0, b@day10, c@day20.
    await record('a');
    clock += 10 * DAY;
    await record('b');
    clock += 10 * DAY;
    await record('c');

    // Keep 15 days at day20 → cutoff day5 → only 'a' is old enough to prune.
    const result = pruneForRetention(db, 15, clock);
    expect(result.pruned).toBe(1);
    expect(result.anchor).not.toBeNull();

    // b and c remain, plus the record of the prune itself, and the surviving
    // chain still verifies from the anchor even though 'a' was deleted.
    const verdict = verifyChain(db);
    expect(verdict.valid).toBe(true);
    expect(verdict.count).toBe(3);
  });

  it('exposes rotation over HTTP and keeps /api/verify valid afterwards', async () => {
    await record('x');
    clock += DAY;
    await record('y');
    clock += 30 * DAY;

    app = createApp({ db, auth, now: () => clock, retentionDays: 1 });
    const t = await token();
    const rot = await request(app).post('/api/rotate').set(as(t)).send({ retention_days: 1 });
    expect(rot.status).toBe(200);
    expect(rot.body.pruned).toBeGreaterThanOrEqual(1);

    const verify = await request(app).get('/api/verify').set(as(t));
    expect(verify.body.valid).toBe(true);
  });

  it('never prunes below the configured window, whatever the body asks', async () => {
    await record('x');
    clock += 10 * DAY;
    await record('y');
    clock += 10 * DAY;
    app = createApp({ db, auth, now: () => clock, retentionDays: 15 });
    const t = await token();

    // A fraction of a day used to delete the whole log with verify still green.
    for (const retention_days of [0.00001, 1, 14, 0, -3, '30', 2.5]) {
      const res = await request(app).post('/api/rotate').set(as(t)).send({ retention_days });
      expect(res.status, JSON.stringify(retention_days)).toBe(422);
    }
    expect((db.prepare('SELECT COUNT(*) AS n FROM audit_events').get() as { n: number }).n).toBe(2);

    // A LONGER window is fine, and so is the configured one.
    expect((await request(app).post('/api/rotate').set(as(t)).send({ retention_days: 30 })).body.pruned).toBe(0);
    expect((await request(app).post('/api/rotate').set(as(t)).send({})).body.pruned).toBe(1);
  });

  it('refuses any override when retention is off, and prunes nothing', async () => {
    await record('x');
    clock += 30 * DAY;
    const t = await token(); // default app: RETENTION_DAYS=0, keep forever
    expect((await request(app).post('/api/rotate').set(as(t)).send({ retention_days: 1 })).status).toBe(422);
    expect((await request(app).post('/api/rotate').set(as(t)).send({})).body.pruned).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM audit_events').get() as { n: number }).n).toBe(1);
  });

  it('records the prune in the chain itself', async () => {
    await record('a');
    clock += 10 * DAY;
    await record('b');
    clock += 10 * DAY;
    const result = pruneForRetention(db, 15, clock, 'user:42');

    const tail = db.prepare('SELECT * FROM audit_events ORDER BY id DESC LIMIT 1').get() as {
      actor: string;
      action: string;
      metadata: string;
    };
    expect(tail).toMatchObject({ actor: 'user:42', action: 'audit.pruned' });
    expect(JSON.parse(tail.metadata)).toMatchObject({ count: 1, retention_days: 15, previous_anchor: null, anchor: result.anchor });
    expect(verifyChain(db).valid).toBe(true);
  });

  describe('the prune names the person who asked for it', () => {
    const pruneEvent = (): { actor: string } =>
      db.prepare("SELECT actor FROM audit_events WHERE action = 'audit.pruned' ORDER BY id DESC LIMIT 1").get() as {
        actor: string;
      };
    const aged = async (): Promise<void> => {
      await record('a');
      clock += 30 * DAY;
    };

    it('under the admin session’s user', async () => {
      await aged();
      app = createApp({ db, auth, now: () => clock, retentionDays: 1 });
      expect((await request(app).post('/api/rotate').set(as(await token())).send({})).body.pruned).toBe(1);
      expect(pruneEvent().actor).toBe('admin');
    });

    it('under the PS-01 user behind a seam token, or the key when it names no one', async () => {
      await aged();
      const identityFetch = async (_url: string, init?: { body?: string }) => {
        const tok = JSON.parse(init!.body!).token as string;
        return {
          ok: true,
          status: 200,
          json: async () =>
            tok === 'psk_machine'
              ? { valid: true, org_slug: 'acme', permissions: ['platform:admin'] }
              : { valid: true, org_slug: 'acme', claims: { userId: 7, orgId: 1, tokenVersion: 0 }, permissions: ['platform:admin'] },
        };
      };
      app = createApp({ db, auth: { ...auth, identityUrl: 'http://identity.test', identityOrg: 'acme' }, now: () => clock, retentionDays: 1, identityFetch });
      expect((await request(app).post('/api/rotate').set(as('ps01-person')).send({})).body.pruned).toBe(1);
      expect(pruneEvent().actor).toBe('ps-01:user:7');

      await record('b');
      clock += 30 * DAY;
      expect((await request(app).post('/api/rotate').set(as('psk_machine')).send({})).body.pruned).toBeGreaterThan(0);
      expect(pruneEvent().actor).toBe('ps-01:api-key');
    });

    it('stays out of reach of a bare service token, which names no one', async () => {
      app = createApp({ db, auth, now: () => clock, retentionDays: 1 });
      expect((await request(app).post('/api/rotate').set(svc).send({})).status).toBe(401);
    });
  });

  it('detects tampering in the surviving segment after a prune', async () => {
    await record('a');
    clock += 10 * DAY;
    await record('b');
    clock += 10 * DAY;
    await record('c');
    pruneForRetention(db, 15, clock); // prunes 'a', keeps b + c

    // Tamper with a surviving event.
    const survivor = db.prepare('SELECT id FROM audit_events ORDER BY id DESC LIMIT 1').get() as { id: number };
    withTheFile(db).prepare("UPDATE audit_events SET action = 'tampered' WHERE id = ?").run(survivor.id);
    expect(verifyChain(db).valid).toBe(false);
  });
});

describe('retention when the clock is not monotonic', () => {
  it('still prunes a prefix of the chain, so the survivors verify', async () => {
    // A backwards clock step — an NTP correction, a restored backup — makes
    // recorded_at disagree with the chain's id order. Event 'b' is recorded
    // BEFORE 'a' by the wall clock, yet chains after it.
    await record('a'); // day 0
    clock -= 5 * DAY;
    await record('b'); // "day -5", but id 2
    clock += 25 * DAY;
    await record('c'); // day 20

    // Cutoff is day 5: by timestamp that selects 'a' AND 'b' — which is not a
    // prefix, because pruning both while keeping nothing in between is fine,
    // but pruning only the timestamp-old ones out of the middle is not. The
    // prune must resolve to an id and take everything up to it.
    const result = pruneForRetention(db, 15, clock);
    expect(result.pruned).toBe(2);

    const verdict = verifyChain(db);
    expect(verdict.valid).toBe(true);
    expect(verdict.count).toBe(2); // c + the prune record
  });

  it('never leaves a hole when the old event sits after a newer one', async () => {
    await record('a'); // day 0 — old
    clock += 30 * DAY;
    await record('b'); // day 30 — recent
    clock -= 29 * DAY;
    await record('c'); // "day 1" by the clock, but id 3

    // By timestamp, 'a' and 'c' are past a day-5 cutoff while 'b' is not.
    // Deleting exactly those would break the chain at 'b' forever.
    pruneForRetention(db, 15, Date.parse('2026-01-01T00:00:00Z') + 20 * DAY);
    expect(verifyChain(db).valid).toBe(true);
  });
});
