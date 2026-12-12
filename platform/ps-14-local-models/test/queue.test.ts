import { describe, expect, it } from 'vitest';
import { Queue } from '../server/queue.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe('the queue', () => {
  it('never computes more at once than it may', async () => {
    const q = new Queue({ parallel: 2, maxWaiting: 50, maxWaitingPerCaller: 50 });
    let now = 0;
    let peak = 0;
    const gates = Array.from({ length: 8 }, deferred);
    const runs = gates.map((g, i) =>
      q.run(`c${i}`, 'interactive', async () => {
        now += 1;
        peak = Math.max(peak, now);
        await g.promise;
        now -= 1;
      }),
    );
    for (const g of gates) {
      await new Promise((r) => setTimeout(r, 1));
      g.resolve();
    }
    await Promise.all(runs);
    expect(peak).toBe(2);
    expect(q.snapshot()).toEqual({ running: 0, waiting: { interactive: 0, background: 0 }, parallel: 2 });
  });

  it('puts a person before a machine, and keeps order within each', async () => {
    const q = new Queue({ parallel: 1, maxWaiting: 50, maxWaitingPerCaller: 50 });
    const order: string[] = [];
    const first = deferred();
    const busy = q.run('x', 'background', () => first.promise);
    const jobs = [
      q.run('a', 'background', async () => void order.push('night-1')),
      q.run('b', 'background', async () => void order.push('night-2')),
      q.run('c', 'interactive', async () => void order.push('person-1')),
      q.run('d', 'interactive', async () => void order.push('person-2')),
    ];
    expect(q.snapshot().waiting).toEqual({ interactive: 2, background: 2 });
    first.resolve();
    await Promise.all([busy, ...jobs]);
    expect(order).toEqual(['person-1', 'person-2', 'night-1', 'night-2']);
  });

  it('refuses one more call from a module that already waits enough, but not from another', async () => {
    const q = new Queue({ parallel: 1, maxWaiting: 50, maxWaitingPerCaller: 2 });
    const hold = deferred();
    const busy = q.run('mod-18', 'background', () => hold.promise);
    const waiting = [q.run('mod-18', 'background', async () => 1), q.run('mod-18', 'background', async () => 2)];
    await expect(q.run('mod-18', 'background', async () => 3)).rejects.toMatchObject({ status: 429 });
    const other = q.run('mod-12', 'interactive', async () => 4);
    hold.resolve();
    await Promise.all([busy, ...waiting, other]);
  });

  it('refuses when the whole queue is full', async () => {
    const q = new Queue({ parallel: 1, maxWaiting: 1, maxWaitingPerCaller: 10 });
    const hold = deferred();
    const busy = q.run('a', 'interactive', () => hold.promise);
    const one = q.run('b', 'interactive', async () => 1);
    await expect(q.run('c', 'interactive', async () => 2)).rejects.toMatchObject({ status: 429 });
    hold.resolve();
    await Promise.all([busy, one]);
  });

  it('drops a call whose caller went away while it waited, without computing it', async () => {
    const q = new Queue({ parallel: 1, maxWaiting: 10, maxWaitingPerCaller: 10 });
    const hold = deferred();
    const busy = q.run('a', 'interactive', () => hold.promise);
    const gone = new AbortController();
    let computed = false;
    const waiting = q.run('b', 'interactive', async () => void (computed = true), gone.signal);
    gone.abort();
    await expect(waiting).rejects.toMatchObject({ status: 499 });
    expect(q.snapshot().waiting.interactive).toBe(0);
    hold.resolve();
    await busy;
    expect(computed).toBe(false);
  });
});
