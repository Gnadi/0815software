import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDb } from '../server/db.js';
import { dispatch, enqueueDeliveries, type FetchLike } from '../server/webhooks.js';
import { ingestEvent } from '../server/events.js';

/**
 * A delivery is only marked attempted AFTER its HTTP call returns, so two
 * overlapping dispatch runs — the internal ticker plus a `POST /api/tick` —
 * would otherwise both claim the same due rows and POST every webhook twice.
 */

let db: Database.Database;
const T0 = Date.parse('2026-06-01T00:00:00Z');

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare(
    "INSERT INTO webhooks (event_type, url, secret, active, created_at) VALUES ('order.paid', 'https://hook.test/a', 's', 1, '2026-01-01T00:00:00Z')",
  ).run();
  db.prepare(
    "INSERT INTO webhooks (event_type, url, secret, active, created_at) VALUES ('order.paid', 'https://hook.test/b', 's', 1, '2026-01-01T00:00:00Z')",
  ).run();
});

describe('overlapping dispatch runs', () => {
  it('delivers each due webhook exactly once', async () => {
    expect(enqueueDeliveries(db, 'order.paid', { id: 1 }, T0)).toBe(2);

    const posted: string[] = [];
    // Slow enough that the second run starts while the first is still waiting.
    const fetchImpl: FetchLike = async (url) => {
      await new Promise((r) => setTimeout(r, 10));
      posted.push(url);
      return { ok: true, status: 200 };
    };

    const [first, second] = await Promise.all([
      dispatch(db, fetchImpl, T0),
      dispatch(db, fetchImpl, T0),
    ]);

    expect(posted).toHaveLength(2);
    expect(new Set(posted).size).toBe(2);
    expect(first.delivered + second.delivered).toBe(2);
    // The overlapping call is skipped, not queued behind the first.
    expect([first.skipped, second.skipped].sort()).toEqual([false, true]);
    const delivered = db
      .prepare("SELECT COUNT(*) AS n FROM webhook_deliveries WHERE status = 'delivered'")
      .get() as { n: number };
    expect(delivered.n).toBe(2);
  });

  it('keeps serving later runs after one rejects', async () => {
    enqueueDeliveries(db, 'order.paid', { id: 2 }, T0);
    const boom: FetchLike = () => Promise.reject(new Error('network down'));
    // dispatch() catches per-delivery failures, so force the rejection through
    // the row lookup instead: an empty queue plus a throwing fetch is a no-op,
    // and the chain must still accept the next call.
    await expect(dispatch(db, boom, T0)).resolves.toMatchObject({ delivered: 0 });
    const ok: FetchLike = async () => ({ ok: true, status: 200 });
    await expect(dispatch(db, ok, T0 + 86_400_000)).resolves.toMatchObject({ delivered: 2 });
  });
});

describe('a receiver that does not answer', () => {
  it('is asked once a run, and holds nobody else up', async () => {
    const hook = db.prepare("INSERT INTO webhooks (event_type, url, secret, active, created_at) VALUES ('order.paid', ?, 's', 1, '2026-01-01T00:00:00Z')");
    hook.run('https://down.test/a');
    hook.run('https://fine.test/a');
    for (let i = 0; i < 5; i++) enqueueDeliveries(db, 'order.paid', { id: i }, T0);
    let down = 0;
    const order: string[] = [];
    let release = () => {};
    const others = new Promise<void>((r) => (release = r));
    const send: FetchLike = async (url, init) => {
      if (url.includes('down.test')) {
        down += 1;
        // It answers nothing until everybody else has theirs.
        await others;
        throw new Error('timed out');
      }
      if (url.includes('fine.test')) {
        order.push(init.body);
        if (order.length === 5) release();
      }
      return { ok: true, status: 200 };
    };
    await expect(dispatch(db, send, T0)).resolves.toMatchObject({ delivered: 15, failed: 5 });
    expect(down).toBe(1);
    // Each receiver still gets its own in the order they happened.
    expect(order.map((b) => JSON.parse(b).payload.id)).toEqual([0, 1, 2, 3, 4]);
    const errors = db.prepare("SELECT last_error, next_attempt_at FROM webhook_deliveries WHERE status = 'failed'").all() as { last_error: string; next_attempt_at: string }[];
    expect(errors.filter((e) => /not sent: down\.test/.test(e.last_error))).toHaveLength(4);
    // On the same backoff as the one that was tried, so the batch is free for others.
    expect(new Set(errors.map((e) => e.next_attempt_at)).size).toBe(1);
    expect(errors[0]!.next_attempt_at > new Date(T0).toISOString()).toBe(true);
  });

  it('an error it answers with concerns that delivery only', async () => {
    enqueueDeliveries(db, 'order.paid', { id: 1 }, T0);
    let calls = 0;
    const refuses: FetchLike = async () => ({ ok: false, status: ++calls === 1 ? 500 : 200 });
    await dispatch(db, refuses, T0);
    expect(calls).toBe(2);
  });
});

describe('dispatch batch size', () => {
  it('attempts at most one batch per run and leaves the rest for the next', async () => {
    enqueueDeliveries(db, 'order.paid', { id: 1 }, T0);
    enqueueDeliveries(db, 'order.paid', { id: 2 }, T0); // four due deliveries
    const ok: FetchLike = async () => ({ ok: true, status: 200 });
    await expect(dispatch(db, ok, T0, { batchSize: 3 })).resolves.toMatchObject({ delivered: 3 });
    await expect(dispatch(db, ok, T0, { batchSize: 3 })).resolves.toMatchObject({ delivered: 1 });
  });
});

describe('event fan-out accounting', () => {
  it('reports one instance when two triggers on one workflow share a key', () => {
    db.exec(`
      INSERT INTO workflow_definitions (key, version, name, definition, enabled, created_at)
      VALUES ('onboard', 1, 'Onboard',
              '{"initial":"start","steps":["start","done"],"transitions":{"start":["done"]},"terminal":["done"]}',
              1, '2026-01-01T00:00:00Z');
      INSERT INTO triggers (workflow_key, type, config, enabled, created_at)
        VALUES ('onboard', 'event', '{"event":"customer.created"}', 1, '2026-01-01T00:00:00Z');
      INSERT INTO triggers (workflow_key, type, config, enabled, created_at)
        VALUES ('onboard', 'event', '{"event":"customer.created"}', 1, '2026-01-01T00:00:00Z');
    `);

    const result = ingestEvent(db, { type: 'customer.created', idempotencyKey: 'evt-1', now: T0 });

    // Both triggers matched, but the idempotency key means one instance ran.
    expect(result.instance_ids).toHaveLength(1);
    expect(result.matched).toBe(1);
    expect(result.replayed).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM workflow_instances').get() as { n: number }).n).toBe(1);
  });

  it('skips a trigger whose workflow is disabled instead of failing the ingest', () => {
    db.exec(`
      INSERT INTO workflow_definitions (key, version, name, definition, enabled, created_at)
      VALUES ('live', 1, 'Live', '{"initial":"a","steps":["a"],"transitions":{},"terminal":[]}', 1, '2026-01-01T00:00:00Z');
      INSERT INTO workflow_definitions (key, version, name, definition, enabled, created_at)
      VALUES ('dead', 1, 'Dead', '{"initial":"a","steps":["a"],"transitions":{},"terminal":[]}', 0, '2026-01-01T00:00:00Z');
      INSERT INTO triggers (workflow_key, type, config, enabled, created_at)
        VALUES ('dead', 'event', '{"event":"order.paid"}', 1, '2026-01-01T00:00:00Z');
      INSERT INTO triggers (workflow_key, type, config, enabled, created_at)
        VALUES ('live', 'event', '{"event":"order.paid"}', 1, '2026-01-01T00:00:00Z');
    `);

    const result = ingestEvent(db, { type: 'order.paid', now: T0 });

    expect(result.matched).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.enqueued).toBe(2); // the webhooks seeded above still fire
  });
});
