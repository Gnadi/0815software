import { spawn, type ChildProcess } from 'node:child_process';
import { msg } from '../shared/i18n.js';
import { createRequire } from 'node:module';

/**
 * Where report queries run: a process of its own, killed when it is over
 * budget.
 *
 * SQLite works inside one native call until the next row is ready. A
 * `COUNT(*)` over an accidental cross join yields no row for hours, and
 * nothing in this process can interrupt it — better-sqlite3 exposes neither a
 * progress handler nor `sqlite3_interrupt`, and `worker.terminate()` waits
 * for the native call to return. In the server's own thread one such report
 * stops the module for everybody; a separate process can simply be killed.
 *
 * The child gets the path of the source database and nothing else: no
 * environment (this module's secrets are in there), and it opens the file
 * read-only like `openSourceDb` does.
 */

/** Reads one request at a time: `{ sql, bind, maxRows }` → the rows, or why not. */
const CHILD = `
const [, driver, path] = process.argv;
let db;
process.on('disconnect', () => process.exit());
process.on('message', ({ sql, bind, maxRows }) => {
  let step = 'could not be prepared';
  try {
    if (!db) db = new (require(driver))(path, { readonly: true, fileMustExist: true });
    const started = Date.now();
    const stmt = db.prepare(sql);
    if (!stmt.reader) return process.send({ error: 'Only queries that return rows are allowed' });
    stmt.raw(true);
    const columns = stmt.columns().map((c) => c.name);
    step = 'failed';
    const rows = [];
    let truncated = false;
    // An empty object is refused for a statement without parameters.
    for (const row of stmt.iterate(...(Object.keys(bind).length > 0 ? [bind] : []))) {
      if (rows.length >= maxRows) { truncated = true; break; }
      rows.push(row);
    }
    process.send({ columns, rows, truncated, elapsed_ms: Date.now() - started });
  } catch (err) {
    process.send({ error: 'Query ' + step + ': ' + err.message });
  }
});
process.send({ ready: true });
`;

/** What the script above says, for the catalogue: nobody reads texts out of a string. */
export const PROCESS_TEXTS = [
  msg('Only queries that return rows are allowed'),
  msg('Query could not be prepared: {reason}'),
  msg('Query failed: {reason}'),
];

const DRIVER = createRequire(import.meta.url).resolve('better-sqlite3');
/** Queries running at the same time; the next one waits its turn. */
const MAX_PROCESSES = 3;
/** An idle process is ended after this, and with it the ~40 MB it holds. */
const IDLE_MS = 60_000;
/** For the process to come up at all, before the query's own budget starts. */
const START_MS = 30_000;

export interface RawResult {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
  elapsed_ms: number;
}

/** Why there is no result; `over` when the time ran out. */
export class QueryProcessError extends Error {
  constructor(
    message: string,
    readonly over = false,
  ) {
    super(message);
  }
}

type Message = { ready: true } | { error: string } | RawResult;

interface Runner {
  child: ChildProcess;
  path: string;
  idle: NodeJS.Timeout | null;
}

const runners = new Set<Runner>();
const waiting: (() => void)[] = [];
let busy = 0;

// A child busy in a query does not notice that this process is gone.
process.on('exit', () => {
  for (const r of runners) r.child.kill('SIGKILL');
});

function startRunner(path: string): Promise<Runner> {
  // Temporary files of a large sort go where the operator pointed them.
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['TMPDIR', 'SQLITE_TMPDIR']) if (process.env[name]) env[name] = process.env[name];
  const child = spawn(process.execPath, ['--max-old-space-size=1024', '-e', CHILD, '--', DRIVER, path], {
    env,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    serialization: 'advanced',
  });
  // The scheduler must not keep a stopping server alive, nor a test run.
  child.unref();
  (child.channel as { unref?: () => void } | null)?.unref?.();
  const runner: Runner = { child, path, idle: null };
  runners.add(runner);
  child.once('exit', () => {
    runners.delete(runner);
    if (runner.idle) clearTimeout(runner.idle);
  });
  return answer(runner, START_MS, msg('The query process did not start')).then(() => runner);
}

/** The runner's next message, or a failure: too late, or the process ended. */
function answer(runner: Runner, ms: number, late: string): Promise<Message> {
  const { child } = runner;
  return new Promise((done, failed) => {
    const settle = (fn: () => void) => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onExit);
      fn();
    };
    const onMessage = (m: unknown) => settle(() => done(m as Message));
    const onExit = () => settle(() => failed(new QueryProcessError('The query ended without a result — it needs more memory than a report may use')));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(() => failed(new QueryProcessError(late, true)));
    }, ms);
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onExit);
  });
}

/** Run one query against the file at `path`, for at most `timeoutMs`. */
export async function runInProcess(path: string, sql: string, bind: Record<string, unknown>, maxRows: number, timeoutMs: number): Promise<RawResult> {
  if (busy >= MAX_PROCESSES) await new Promise<void>((go) => waiting.push(go));
  busy += 1;
  try {
    let runner = [...runners].find((r) => r.path === path && r.idle !== null);
    if (runner) {
      clearTimeout(runner.idle!);
      runner.idle = null;
    } else {
      runner = await startRunner(path);
    }
    const reply = answer(runner, timeoutMs, msg(`Query exceeded the ${timeoutMs}ms time limit`));
    runner.child.send({ sql, bind, maxRows }, () => {
      // A child that is gone is reported by 'exit' above.
    });
    const message = await reply;
    const { child } = runner;
    runner.idle = setTimeout(() => child.kill(), IDLE_MS);
    runner.idle.unref();
    if ('error' in message) throw new QueryProcessError(message.error);
    return message as RawResult;
  } finally {
    busy -= 1;
    waiting.shift()?.();
  }
}
