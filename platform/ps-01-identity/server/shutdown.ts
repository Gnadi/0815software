import type { Server } from 'node:http';

/**
 * Ending when Docker (or Ctrl-C) says so, instead of being killed for not
 * listening: node as a container's first process ignores SIGTERM unless
 * somebody handles it, so every stop and every update used to wait out the
 * grace period and then cut off whatever was running — a payment order the
 * bank had taken and we had not yet written down among them.
 *
 * No new request is taken, those underway are answered, and the process ends
 * by itself once nothing holds it any more. That covers background work too: a
 * timer is `unref`ed and holds nothing, the call it has open does. The database
 * is closed last, whichever way the process ends.
 */

/** Less than `stop_grace_period` in deploy/provision.mjs: after that Docker kills. */
const GRACE_MS = 25_000;

export function stopCleanly(server: Server, db: { close(): unknown }, opts: { graceMs?: number; onStop?: () => unknown } = {}): void {
  process.once('exit', () => db.close());
  let stopping = false;
  const stop = (signal: string): void => {
    // Asked twice — somebody at a keyboard means it.
    if (stopping) process.exit(130);
    stopping = true;
    console.log(`${signal}: no new requests; ending when those underway are answered`);
    server.close();
    // A browser keeps its connection open for the next request; close() ends
    // only those that are idle at this moment.
    setInterval(() => server.closeIdleConnections(), 100).unref();
    setTimeout(() => {
      console.warn('something is still running — ending without it');
      process.exit(0);
    }, opts.graceMs ?? GRACE_MS).unref();
    // Programs of our own that would hold the process (a browser, a runner).
    void Promise.resolve()
      .then(opts.onStop)
      .catch((err: unknown) => console.error('stopping:', err));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
