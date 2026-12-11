import { DomainError } from './errors.js';
import type { Priority, QueueSnapshot } from '../shared/types.js';

/**
 * Who computes next.
 *
 * A CPU computes one answer well and two at half speed each, so calls wait
 * here rather than in the engine, where they would all be slow at once and
 * the first to time out would be the person at the screen. Two rules decide
 * the order:
 *
 *  - **A person before a machine.** `interactive` (someone is looking at a
 *    spinner) goes before `background` (a nightly agent run); within one
 *    priority, first come first served.
 *  - **No module crowds out the rest.** Each caller may have only so many
 *    calls waiting; one more is a 429 at once, not a place at the end of a
 *    queue it would never leave. So is one more than the whole queue holds.
 *
 * A call whose caller has gone (the connection closed while it waited) leaves
 * the queue without being computed — nobody would read the answer.
 */

interface Waiting {
  caller: string;
  priority: Priority;
  start: () => void;
}

export interface QueueOptions {
  parallel: number;
  maxWaiting: number;
  maxWaitingPerCaller: number;
}

export class Queue {
  private running = 0;
  private readonly waiting: Waiting[] = [];

  constructor(private readonly opts: QueueOptions) {}

  snapshot(): QueueSnapshot {
    return {
      running: this.running,
      waiting: {
        interactive: this.waiting.filter((w) => w.priority === 'interactive').length,
        background: this.waiting.filter((w) => w.priority === 'background').length,
      },
      parallel: this.opts.parallel,
    };
  }

  /** Run `job` when its turn comes; resolves with its result and how long it waited. */
  async run<T>(caller: string, priority: Priority, job: () => Promise<T>, signal?: AbortSignal): Promise<{ result: T; waitedMs: number }> {
    const queued = Date.now();
    if (this.running < this.opts.parallel && this.waiting.length === 0) {
      this.running += 1;
    } else {
      const mine = this.waiting.filter((w) => w.caller === caller).length;
      if (mine >= this.opts.maxWaitingPerCaller) {
        throw new DomainError(429, `${caller} already has ${mine} calls waiting for the local model — wait for those first`);
      }
      if (this.waiting.length >= this.opts.maxWaiting) {
        throw new DomainError(429, `The local model has ${this.waiting.length} calls waiting — try again later`);
      }
      await new Promise<void>((resolve, reject) => {
        // `next()` counts the slot as taken before it starts this entry, so a
        // second finish in the same tick cannot hand the slot out twice.
        const entry: Waiting = { caller, priority, start: resolve };
        // Interactive calls go in front of every background one, behind the interactive ones already waiting.
        const at = priority === 'interactive' ? this.waiting.findIndex((w) => w.priority === 'background') : -1;
        if (at < 0) this.waiting.push(entry);
        else this.waiting.splice(at, 0, entry);
        signal?.addEventListener('abort', () => {
          const i = this.waiting.indexOf(entry);
          if (i < 0) return; // already started: the job itself sees the signal
          this.waiting.splice(i, 1);
          reject(new DomainError(499, 'The caller went away while the call was waiting'));
        });
      });
    }
    const waitedMs = Date.now() - queued;
    try {
      return { result: await job(), waitedMs };
    } finally {
      this.running -= 1;
      this.next();
    }
  }

  private next(): void {
    while (this.running < this.opts.parallel && this.waiting.length > 0) {
      const entry = this.waiting.shift()!;
      this.running += 1;
      entry.start();
    }
  }
}
