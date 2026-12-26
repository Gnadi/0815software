import { runInNewContext } from 'node:vm';

/**
 * Run a synchronous reader of somebody else's file, and give up after `ms`.
 *
 * The readers here are written to take time in proportion to the file. This is
 * for the pattern somebody missed: one crafted file must cost seconds, not the
 * service — a regular expression that backtracks holds the only thread there
 * is, and no `await` or timer gets a turn to stop it. V8 can, and `vm` is the
 * built-in way to ask for it; the function still runs in this module's scope.
 */
export function withTimeLimit<T>(ms: number, fn: () => T): T {
  try {
    return runInNewContext('fn()', { fn }, { timeout: ms }) as T;
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new TimeLimitError(`gave up after ${ms / 1000} seconds`);
    throw err;
  }
}

export class TimeLimitError extends Error {}
