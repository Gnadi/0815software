import { describe, expect, it } from 'vitest';
import { openDb } from '../server/db.js';
import { recordEvent } from '../server/audit.js';
import { configFromEnv } from '../server/config.js';
import { forwardPass, workflowEmitter, type ForwardEvent } from '../server/forward.js';

/**
 * Modules' records become PS-02 events (server/forward.ts): only modules',
 * with no actor and no content, each once, and none lost when PS-02 is down.
 */

const record = (db: ReturnType<typeof openDb>, caller: string, action: string, resource: string) =>
  recordEvent(db, { actor: 'ida@acme.test', action, resource, before: { secret: 1 }, after: { secret: 2 }, metadata: { caller } });

describe('forwarding to PS-02', () => {
  it('starts at the end of the log, then sends modules’ records without actor or content', async () => {
    const db = openDb(':memory:');
    record(db, 'module:mod-12-support-tickets', 'ticket.created', 'ticket:1');
    const sent: ForwardEvent[] = [];
    const emit = async (e: ForwardEvent) => void sent.push(e);
    expect(await forwardPass(db, emit)).toBe(0);
    expect(sent).toEqual([]);

    const r = record(db, 'module:mod-12-support-tickets', 'ticket.created', 'ticket:2');
    record(db, 'service:ps-01-identity', 'login', 'user:ida');
    record(db, 'module:mod-12-support-tickets', 'weird action!', 'ticket:3');
    expect(await forwardPass(db, emit)).toBe(3);
    expect(sent).toEqual([{ type: 'audit.mod-12-support-tickets.ticket.created', payload: { resource: 'ticket:2', at: r.recorded_at, ref: `ps-07:${r.id}` }, idempotency_key: `ps-07:${r.id}` }]);
    expect(JSON.stringify(sent)).not.toMatch(/ida@|secret/);
    expect(await forwardPass(db, emit)).toBe(0);
  });

  it('keeps its place when PS-02 does not take one, and sends it on the next pass', async () => {
    const db = openDb(':memory:');
    await forwardPass(db, async () => undefined);
    record(db, 'module:mod-17-orders-delivery', 'order.created', 'order:1');
    record(db, 'module:mod-17-orders-delivery', 'order.created', 'order:2');
    const sent: string[] = [];
    let down = true;
    const emit = async (e: ForwardEvent) => {
      if (down && e.payload.resource === 'order:2') throw new Error('PS-02 answered 503');
      sent.push(e.payload.resource);
    };
    await expect(forwardPass(db, emit)).rejects.toThrow(/503/);
    down = false;
    await forwardPass(db, emit);
    expect(sent).toEqual(['order:1', 'order:2']);
  });

  it('posts with its own token, and only when WORKFLOW_URL is set', async () => {
    expect(configFromEnv({}).forward).toBeNull();
    const cfg = configFromEnv({ WORKFLOW_URL: 'http://ps-02:4002/', PLATFORM_SERVICE_TOKEN: 't'.repeat(40) }).forward!;
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{}', { status: calls.length === 1 ? 200 : 500 });
    }) as unknown as typeof fetch;
    const emit = workflowEmitter(cfg, fake);
    const event = { type: 'audit.mod-12-support-tickets.ticket.created', payload: { resource: 'ticket:2', at: 'x', ref: 'ps-07:2' }, idempotency_key: 'ps-07:2' };
    await emit(event);
    expect(calls[0]!.url).toBe('http://ps-02:4002/api/events');
    expect((calls[0]!.init.headers as Record<string, string>)['X-Service-Token']).toBe('t'.repeat(40));
    await expect(emit(event)).rejects.toThrow(/500/);
  });
});
