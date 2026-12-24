import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * server/shutdown.ts in a process of its own, as Docker ends one: a request
 * answered after 400 ms that then writes, and background work that writes
 * after 700 ms.
 */
const here = import.meta.dirname;
const SCRIPT = `
import { createServer } from 'node:http';
import Database from ${JSON.stringify(import.meta.resolve('better-sqlite3'))};
import { stopCleanly } from ${JSON.stringify(resolve(here, '../server/shutdown.ts'))};
const db = new Database(process.argv[2]);
db.pragma('journal_mode = WAL');
db.exec('CREATE TABLE t (what TEXT)');
const write = (what) => db.prepare('INSERT INTO t VALUES (?)').run(what);
const server = createServer((req, res) => {
  if (req.url === '/hang') return;
  if (req.url === '/quick') return void res.end('ok');
  setTimeout(() => write('background'), 700);
  setTimeout(() => { write('request'); res.end('done'); }, 400);
});
setInterval(() => {}, 50).unref();
stopCleanly(server, db, { graceMs: Number(process.argv[3]) });
server.listen(0, '127.0.0.1', () => process.send(server.address().port));
`;

let dir: string;
let child: ChildProcess;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stop-'));
});
afterEach(() => {
  child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

async function start(graceMs: number): Promise<string> {
  const file = join(dir, 'server.mts');
  writeFileSync(file, SCRIPT);
  child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), file, join(dir, 'x.db'), String(graceMs)], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const port = await new Promise((r) => child.once('message', r));
  child.disconnect();
  return `http://127.0.0.1:${port}`;
}
const ended = () => new Promise<number | null>((r) => child.once('exit', (code) => r(code)));

describe('ending on SIGTERM', () => {
  it('answers the request underway, lets background work write, and closes the database', async () => {
    const url = await start(20_000);
    await (await fetch(`${url}/quick`)).text();
    const exit = ended();
    const answer = fetch(`${url}/slow`).then((r) => r.text());
    await new Promise((r) => setTimeout(r, 150));
    const asked = Date.now();
    child.kill('SIGTERM');
    expect(await answer).toBe('done');
    await expect(fetch(`${url}/quick`)).rejects.toThrow();
    expect(await exit).toBe(0);
    // By itself: not at the end of the grace period, nor after the 5 s node keeps a used connection.
    expect(Date.now() - asked).toBeLessThan(3_000);
    // Closed, not cut off: SQLite leaves its log beside the file otherwise.
    expect(existsSync(join(dir, 'x.db-wal'))).toBe(false);
    const db = new Database(join(dir, 'x.db'));
    expect(db.prepare('SELECT what FROM t').pluck().all()).toEqual(['request', 'background']);
    db.close();
  });

  it('does not wait for ever', async () => {
    const url = await start(300);
    const exit = ended();
    const answer = fetch(`${url}/hang`).then(
      () => 'answered',
      () => 'cut off',
    );
    await new Promise((r) => setTimeout(r, 150));
    child.kill('SIGTERM');
    expect(await exit).toBe(0);
    expect(await answer).toBe('cut off');
  });
});
