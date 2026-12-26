#!/usr/bin/env node
/**
 * Backups for ONE stack — snapshot, encrypt, send off the host, keep, verify,
 * restore. Run on the host, next to Docker; Node built-ins and the host's
 * `tar` (plus `sftp` for sftp:// targets), nothing else.
 *
 *   node deploy/backup.mjs setup   [stack-dir]   # where should backups go? writes backup.env
 *   node deploy/backup.mjs check   [stack-dir]   # config valid, every target writable?
 *   node deploy/backup.mjs run     [stack-dir]   # the nightly job (backup.sh calls this)
 *   node deploy/backup.mjs list    [stack-dir]   # archives on each target
 *   node deploy/backup.mjs verify  [stack-dir]   # fetch + decrypt the newest — a restore drill
 *   node deploy/backup.mjs restore [stack-dir] [--archive NAME] [--from TARGET] [--apply --yes]
 *
 * What `run` does, and why in this order:
 *
 *  0. Every service and module the stack's manifest.json names must take part:
 *     one that is stopped, restarting or does not answer is a failure, not a
 *     container without data.
 *  1. Every running container that ships scripts/backup.mjs snapshots its own
 *     database (online-consistent, better-sqlite3's backup API) and its files
 *     into a fresh run-<stamp> folder on its own volume. The containers are
 *     asked, never listed here — a hardcoded list is how PS-11 and every module
 *     once went unbacked-up.
 *  2. Older run folders beyond BACKUP_KEEP_LOCAL are pruned, so the volume
 *     does not fill up with snapshots nobody deletes.
 *  3. The snapshots, plus the stack's own files (.env, compose file, Caddyfile,
 *     manifest), become ONE archive: a restore on a new host needs the secrets
 *     as much as the data — a database is useless with the wrong
 *     SESSION_SECRET, and PS-12's bank keys with the wrong EBICS_KEY_SECRET.
 *     backup.env is NOT included: it holds the passphrase that opens the
 *     archive and the target's credentials.
 *  4. The archive is encrypted (lib/backup-crypto.mjs) and copied to every
 *     target in BACKUP_TARGETS; each target then applies retention.
 *  5. backup-status.json records the outcome. A failure POSTs to
 *     BACKUP_ALERT_URL and, when the stack runs PS-03, reaches the admins'
 *     phones as an ops event; a success pings BACKUP_HEARTBEAT_URL, whose silence is
 *     what tells you about the backup that never ran at all.
 *
 * Exit code 0 only when every container was snapshotted AND every target holds
 * the archive. Anything less is a failure, loudly — a backup that is "mostly
 * fine" is the one you find out about on the day you need it.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { decryptFile, encryptFile } from './lib/backup-crypto.mjs';
import { CONFIG_FILE, ConfigError, KEYS, loadConfig, parseEnvFile, renderConfig } from './lib/backup-config.mjs';
import { selectRetained } from './lib/backup-retention.mjs';
import { openTarget, TargetError } from './lib/backup-targets.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ARCHIVE_FORMAT = 1;

/**
 * The stack's own files that go into an archive — what provision.mjs writes,
 * plus compose override files an operator may have added, and backup.sh —
 * on a new host it is what runs the restore. A list, not "everything in the
 * folder": backup.env must never be in an archive.
 * certs/ holds the company's certificate or Caddy's own authority (a stack
 * in the company network, docs/NETWORK.md): without it a restored stack
 * either does not start or signs with a root no device trusts.
 * erasures.txt says who asked to be erased and when (erasuresToRepeat).
 */
const STACK_FILE = /^(\.env|(docker-)?compose(\.[\w-]+)?\.ya?ml|Caddyfile|README\.md|VERFAHRENSDOKUMENTATION\.md|manifest\.json|monitoring|backup\.sh|certs|erasures\.txt)$/;

/** Where node-exporter picks up this tool's metric (provision.mjs writes the folder). */
const METRICS_DIR = join('monitoring', 'textfile');

class BackupError extends Error {}

// ── small helpers ────────────────────────────────────────────────────────────

function log(msg) {
  console.log(`[backup] ${msg}`);
}

function warn(msg) {
  console.error(`[backup] ${msg}`);
}

/** Run a command; resolve stdout, reject with stderr. `inherit` streams output through. */
function sh(cmd, args, { cwd, inherit = false } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', inherit ? 'inherit' : 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => {
      stderr += c;
      if (inherit) process.stderr.write(c);
    });
    child.on('error', (err) =>
      reject(new BackupError(err.code === 'ENOENT' ? `\`${cmd}\` is not installed on this host` : err.message)),
    );
    child.on('close', (code) =>
      code === 0
        ? resolvePromise(stdout)
        : reject(new BackupError(`${cmd} ${args.slice(0, 3).join(' ')} … failed: ${stderr.trim() || `exit ${code}`}`)),
    );
  });
}

const compose = (stackDir, args, opts) => sh('docker', ['compose', ...args], { cwd: stackDir, ...opts });

/** "20261107T020000Z" — sortable, filename-safe, UTC. */
export function stampOf(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function dateOfStamp(stamp) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(stamp);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : null;
}

/** The stack's name as it appears in archive names: the provisioned customer, else the folder. */
export function stackNameOf(stackDir) {
  let name = basename(resolve(stackDir));
  const manifest = join(stackDir, 'manifest.json');
  if (existsSync(manifest)) {
    try {
      name = JSON.parse(readFileSync(manifest, 'utf8')).customer || name;
    } catch {
      // A broken manifest is the provisioner's problem; the folder name will do.
    }
  }
  return name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'stack';
}

/** Archive names this stack owns. Nothing else on a target is ever touched. */
export function archiveName(stack, date) {
  return `0815-${stack}-${stampOf(date)}.bak`;
}

export function parseArchiveName(stack, name) {
  const m = new RegExp(`^0815-${stack.replace(/[-]/g, '\\-')}-(\\d{8}T\\d{6}Z)\\.bak$`).exec(name);
  if (!m) return null;
  const date = dateOfStamp(m[1]);
  return date ? { name, date } : null;
}

async function listArchives(target, stack) {
  return (await target.list())
    .map((n) => parseArchiveName(stack, n))
    .filter(Boolean)
    .sort((a, b) => b.date.getTime() - a.date.getTime());
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

function openTargets(config, stackDir) {
  return config.targets.map((spec) => ({ spec, target: openTarget(spec, { env: config.env, stackDir }) }));
}

/**
 * A fresh folder of our own for this run, inside BACKUP_WORK_DIR (or
 * .backup-work in the stack). Never the configured folder itself: it is
 * deleted afterwards, and an administrator may well have named a big disk that
 * holds other things.
 */
function openWorkDir(config, stackDir, stack) {
  const configured = config.env.BACKUP_WORK_DIR;
  const base = configured ? resolve(stackDir, configured) : join(resolve(stackDir), '.backup-work');
  mkdirSync(base, { recursive: true });
  const prefix = `0815-backup-${stack}-`;
  // What a killed run left behind: unencrypted snapshots, so it must not stay.
  for (const name of readdirSync(base)) {
    if (!name.startsWith(prefix)) continue;
    const old = join(base, name);
    if (Date.now() - statSync(old).mtimeMs > 24 * 3_600_000) rmSync(old, { recursive: true, force: true });
  }
  const path = mkdtempSync(join(base, prefix)); // mode 0700
  return {
    path,
    close() {
      rmSync(path, { recursive: true, force: true });
      if (configured) return;
      try {
        rmdirSync(base); // our own default folder; only when nothing else is in it
      } catch {
        // another command is still working in there
      }
    },
  };
}

const LOCK_FILE = '.backup.lock';
const LOCK_STALE_MS = 5 * 60_000;

/**
 * One run or applied restore at a time per stack: a restore writing databases
 * while they are being snapshotted would archive half of each. The holder
 * touches the file, so the lock of a killed run expires by itself — a process
 * id would say nothing here, every backup container's is 1.
 */
function lockStack(stackDir) {
  const file = join(stackDir, LOCK_FILE);
  const take = () => writeFileSync(file, `${hostname()} ${new Date().toISOString()}\n`, { flag: 'wx' });
  try {
    take();
  } catch (err) {
    if (err.code !== 'EEXIST') throw new BackupError(`cannot write ${file}: ${err.message}`);
    if (Date.now() - statSync(file).mtimeMs < LOCK_STALE_MS) {
      throw new BackupError(`another backup or restore of this stack is running (${file}: ${readFileSync(file, 'utf8').trim()})`);
    }
    rmSync(file, { force: true });
    take();
  }
  const touch = setInterval(() => {
    try {
      utimesSync(file, new Date(), new Date());
    } catch {
      // gone or unwritable: the run itself reports what is wrong with the disk
    }
  }, 60_000);
  touch.unref();
  return () => {
    clearInterval(touch);
    rmSync(file, { force: true });
  };
}

/**
 * The containers that hold this stack's data and so must be in every backup:
 * what provision.mjs wrote into manifest.json, or, for a compose file written
 * by hand, its services that are Platform Services.
 */
async function expectedServices(stackDir) {
  const file = join(stackDir, 'manifest.json');
  if (existsSync(file)) {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new BackupError(`${file} is not readable (${err.message}) — it says which containers must be backed up`);
    }
    return [
      ...(manifest.services ?? []).map((s) => s.composeName),
      ...(manifest.modules ?? []).map((m) => m.subdomain),
    ].filter(Boolean);
  }
  return serviceLines(await compose(stackDir, ['config', '--services'])).filter((s) => /^ps\d+$/.test(s));
}

const serviceLines = (out) => out.split('\n').map((s) => s.trim()).filter(Boolean);

// ── code run inside the containers ───────────────────────────────────────────
// Passed to `node -e`, so it may only use what a service image has: Node.

/**
 * Does this container back itself up, where do its snapshots go, how big will
 * the next one be, and how much room is there for it? The size is that of what
 * scripts/backup.mjs copies: the database with its WAL, and the folders
 * scripts/backup-files.mjs names. `free` is null where Node cannot say.
 * And whose the database is: the services run as `node` (deploy/run-as-node.mjs)
 * while `exec` arrives as root without root's usual rights, so whatever reads
 * or writes the volume does it as its owner — root, in an image from before.
 */
const PROBE = `const fs=require('fs'),p=require('path');const dir=process.env.BACKUP_DIR||'./backups';
let uid=0,gid=0;try{const s=fs.statSync(process.env.DATABASE_PATH||'./data.db');uid=s.uid;gid=s.gid}catch{}
if(uid&&process.getuid()===0){process.setgroups([gid]);process.setgid(gid);process.setuid(uid)}
const size=f=>{let s;try{s=fs.statSync(f)}catch{return 0}return s.isDirectory()?fs.readdirSync(f).reduce((n,e)=>n+size(p.join(f,e)),0):s.size};
const db=process.env.DATABASE_PATH||'./data.db';let need=size(db)+size(db+'-wal');
try{for(const n of fs.readFileSync('scripts/backup-files.mjs','utf8').match(/['"][A-Z][A-Z0-9]*_DIR['"]/g)||[]){const k=n.slice(1,-1);need+=size(process.env[k]||'./'+k.slice(0,-4).toLowerCase())}}catch{}
let at=p.resolve(dir),free=null;while(!fs.existsSync(at)&&p.dirname(at)!==at)at=p.dirname(at);
try{const s=fs.statfsSync(at);free=s.bavail*s.bsize}catch{}
process.stdout.write(JSON.stringify({script:fs.existsSync('scripts/backup.mjs'),dir,need,free,uid,gid}))`;

/** Keep the newest N run-* folders in BACKUP_DIR, delete the rest. argv[1] = N. */
const PRUNE = `const fs=require('fs'),p=require('path');const d=process.env.BACKUP_DIR||'./backups';const keep=Number(process.argv[1]);if(!(keep>=1))process.exit(2);const runs=fs.existsSync(d)?fs.readdirSync(d).filter(n=>/^run-/.test(n)).sort().reverse():[];for(const n of runs.slice(keep))fs.rmSync(p.join(d,n),{recursive:true,force:true});`;

/** Drop the half-written folder of a snapshot that failed. argv[1] = its path. */
const DISCARD = `require('fs').rmSync(process.argv[1],{recursive:true,force:true})`;

/**
 * Put one service's snapshot back, from RESTORE_FROM into the places the
 * container's own env names. A files folder "<prefix>-<stamp>" goes back to
 * <PREFIX>_DIR — the naming every module's backup.mjs uses
 * (deploy/test/backup.test.ts pins it).
 *
 * argv[1] says which half:
 *  - `apply` copies everything beside its target first and only then swaps, so
 *    a full disk or a damaged file stops it before the live data is touched.
 *    What was there — the database with its -wal and -shm (a stale WAL beside a
 *    restored database would be replayed into it) and the folders — is renamed
 *    to "….before-restore" and stays. One already there is from a run that was
 *    cut off: that is the real one, so it is never overwritten.
 *  - `undo` puts it back (or takes away what a volume that was empty got, and
 *    says so with exit code 6); `keep` deletes it, once every service has made it.
 */
const RESTORE = `const fs=require('fs'),p=require('path');const step=process.argv[1];const src=process.env.RESTORE_FROM;const names=fs.readdirSync(src);
const db=names.filter(n=>/^backup-.*\\.db$/.test(n)).sort().pop();if(!db){console.error('no database snapshot in '+src);process.exit(3);}
const target=process.env.DATABASE_PATH||'./data.db';const old='.before-restore';const side=['-wal','-shm','-journal'];const put=[[p.join(src,db),target]];
for(const n of names){const m=/^([a-z]+)-\\d/.exec(n);if(!m||n.startsWith('backup-')||!fs.statSync(p.join(src,n)).isDirectory())continue;
const env=m[1].toUpperCase()+'_DIR';const dest=process.env[env];if(!dest){console.error(n+' needs '+env+', which this container does not set');process.exit(4);}put.push([p.join(src,n),dest]);}
const rm=f=>fs.rmSync(f,{recursive:true,force:true});const files=t=>t===target?[t,...side.map(s=>t+s)]:[t];const kept=t=>t+old;
if(step==='apply'){
const size=f=>{const s=fs.statSync(f);return s.isDirectory()?fs.readdirSync(f).reduce((n,e)=>n+size(p.join(f,e)),0):s.size};
fs.mkdirSync(p.dirname(target),{recursive:true});const s=fs.statfsSync(p.dirname(target));const need=put.reduce((n,[from])=>n+size(from),0)+67108864;
if(s.bavail*s.bsize<need){console.error('not enough room on the volume: the archive is written beside the present data first and needs '+Math.ceil(need/1048576)+' MiB, '+Math.floor(s.bavail*s.bsize/1048576)+' are free');process.exit(5);}
for(const [from,to] of put){rm(to+'.restoring');fs.cpSync(from,to+'.restoring',{recursive:true});}
const empty=kept(target)+'-empty';if(!fs.existsSync(target)&&!fs.existsSync(kept(target)))fs.writeFileSync(empty,'');
for(const [,to] of put){const again=fs.existsSync(kept(to));for(const f of files(to)){if(!fs.existsSync(f))continue;if(again)rm(f);else fs.renameSync(f,kept(to)+f.slice(to.length));}
fs.renameSync(to+'.restoring',to);console.log('restored '+to);}
}else if(step==='undo'){const empty=fs.existsSync(kept(target)+'-empty');
for(const [,to] of put){rm(to+'.restoring');if(!empty&&!fs.existsSync(kept(to)))continue;
for(const f of files(to)){rm(f);const k=kept(to)+f.slice(to.length);if(fs.existsSync(k))fs.renameSync(k,f);}}
if(empty){rm(kept(target)+'-empty');console.error('was empty before the restore, and is again');process.exit(6);}
}else if(step==='keep'){rm(kept(target)+'-empty');for(const [,to] of put)for(const f of files(to))rm(kept(to)+f.slice(to.length));}
else process.exit(2);`;

/** Left free beside what is written: SQLite stops at a full disk, and the stack is on it. */
const RESERVE = 64 * 1024 * 1024;

/**
 * Said before the first byte is written. Finding out by running full takes the
 * room the live databases need for their next write: a backup must not be what
 * stops the stack.
 *
 * @param {number} need bytes about to be written
 * @param {number | null} free bytes available, null where nobody can say
 * @returns {string | null} what is missing
 */
export function shortOfSpace(need, free) {
  if (free === null || need + RESERVE <= free) return null;
  const mib = (n) => `${Math.ceil(n / 1024 / 1024)} MiB`;
  return `needs about ${mib(need + RESERVE)}, ${mib(free)} are free`;
}

function freeAt(dir) {
  const s = statfsSync(dir);
  return s.bavail * s.bsize;
}

// ── run ──────────────────────────────────────────────────────────────────────

/** Step 1+2: snapshot every container that can, copy the snapshots out, prune old ones. */
async function snapshotContainers(stackDir, servicesDir, stamp, keepLocal) {
  const running = serviceLines(await compose(stackDir, ['ps', '--services', '--status', 'running']));
  const expected = await expectedServices(stackDir);
  const done = [];
  /** @type {{ svc: string, why: string }[]} */
  const failed = [];
  const fail = (svc, why) => {
    warn(`FAILED: ${svc} — ${why}`);
    failed.push({ svc, why });
  };
  for (const svc of expected) {
    if (!running.includes(svc)) fail(svc, 'is not running');
  }
  for (const svc of running) {
    let probe;
    try {
      probe = JSON.parse(await compose(stackDir, ['exec', '-T', svc, 'node', '-e', PROBE]));
    } catch (err) {
      // No Node in it (Caddy, Prometheus …) means no business data — unless
      // it is one of ours, which has Node: then it could not be asked.
      if (expected.includes(svc)) fail(svc, `did not answer: ${err.message}`);
      continue;
    }
    if (!probe.script) {
      if (expected.includes(svc)) fail(svc, 'has no scripts/backup.mjs');
      continue;
    }
    const runDir = `${probe.dir.replace(/\/+$/, '')}/run-${stamp}`;
    const asOwner = ['-u', `${probe.uid ?? 0}:${probe.gid ?? 0}`];
    let ok = false;
    try {
      const short = shortOfSpace(probe.need, probe.free);
      if (short) throw new BackupError(`no room for its snapshot in ${probe.dir}: it ${short}`);
      log(`snapshot ${svc}`);
      // node, not `npm run backup`: the release images carry no npm (deploy/Dockerfile).
      await compose(stackDir, ['exec', '-T', ...asOwner, '-e', `BACKUP_DIR=${runDir}`, svc, 'node', 'scripts/backup.mjs']);
      // Where only the copy has no room, the snapshot in the container stays.
      const shortHere = shortOfSpace(probe.need, freeAt(servicesDir));
      if (shortHere) {
        fail(svc, `no room in the work folder: its copy ${shortHere} — name a bigger disk in BACKUP_WORK_DIR`);
      } else {
        await compose(stackDir, ['cp', `${svc}:${runDir}`, join(servicesDir, svc)]);
        done.push(svc);
      }
      ok = true;
    } catch (err) {
      fail(svc, err.message);
    }
    try {
      // After a failure too: a full volume is the likeliest reason for one, and
      // only pruning makes room for tomorrow's snapshot.
      if (!ok) await compose(stackDir, ['exec', '-T', ...asOwner, svc, 'node', '-e', DISCARD, runDir]);
      await compose(stackDir, ['exec', '-T', ...asOwner, svc, 'node', '-e', PRUNE, String(keepLocal)]);
    } catch (err) {
      // Not fatal for tonight's backup, but the volume will fill up: say so.
      warn(`could not prune old snapshots in ${svc}: ${err.message}`);
    }
  }
  return { done, failed };
}

/** Step 3: the stack's own files — what a fresh host needs besides the data. */
function copyStackFiles(stackDir, dest) {
  mkdirSync(dest, { recursive: true });
  const copied = [];
  for (const name of readdirSync(stackDir)) {
    if (!STACK_FILE.test(name)) continue;
    cpSync(join(stackDir, name), join(dest, name), { recursive: true });
    copied.push(name);
  }
  return copied;
}

function writeStatus(stackDir, status) {
  writeFileSync(join(stackDir, 'backup-status.json'), `${JSON.stringify(status, null, 2)}\n`);
  if (status.ok) writeMetric(stackDir, new Date(status.finishedAt));
}

/**
 * When the last backup succeeded, where the stack's node-exporter reads it
 * (monitoring/, provision.mjs): the one alert that also fires when no backup
 * ran at all. Only success is written, so the age keeps growing after a
 * failure. Renamed into place, because the exporter may read at any moment.
 */
function writeMetric(stackDir, at) {
  const dir = join(stackDir, METRICS_DIR);
  if (!existsSync(dir)) return;
  const file = join(dir, 'backup.prom');
  writeFileSync(
    `${file}.new`,
    '# HELP stack_backup_last_success_timestamp_seconds When the last backup of this stack reached every target.\n' +
      '# TYPE stack_backup_last_success_timestamp_seconds gauge\n' +
      `stack_backup_last_success_timestamp_seconds ${Math.floor(at.getTime() / 1000)}\n`,
    { mode: 0o644 },
  );
  renameSync(`${file}.new`, file);
}

/**
 * @typedef {{ label: string, uploaded: boolean, kept: string[], removed: string[] }} TargetResult
 * @typedef {{ stack: string, startedAt: string, finishedAt: string, host: string, ok: boolean,
 *             errors: string[], archive: { name: string, bytes: number } | null,
 *             services: { backedUp: string[], failed: string[] },
 *             targets: Record<string, TargetResult> }} BackupStatus
 */

/**
 * BACKUP_ALERT_URL from a backup.env that does not load: the typo that stops
 * the backup is exactly what somebody has to be told about.
 */
function alertUrlOfBrokenConfig(stackDir) {
  let raw = process.env.BACKUP_ALERT_URL;
  if (raw === undefined) {
    try {
      raw = /^\s*BACKUP_ALERT_URL\s*=\s*["']?([^"'\r\n]*)/m.exec(readFileSync(join(stackDir, CONFIG_FILE), 'utf8'))?.[1];
    } catch {
      return null;
    }
  }
  raw = raw?.trim();
  return raw && /^https?:\/\/\S+$/.test(raw) ? raw : null;
}

/** @returns {Promise<BackupStatus>} */
export async function runBackup(stackDir, options = {}) {
  const unlock = lockStack(stackDir);
  try {
    return await runLocked(stackDir, options);
  } finally {
    unlock();
  }
}

/** @returns {Promise<BackupStatus>} */
async function runLocked(stackDir, { localOnly = false, now = new Date() } = {}) {
  const stack = stackNameOf(stackDir);
  const stamp = stampOf(now);
  /** @type {string[]} */
  const errors = [];
  /** @type {BackupStatus} */
  const status = {
    stack,
    startedAt: now.toISOString(),
    finishedAt: '',
    host: hostname(),
    ok: false,
    errors,
    archive: null,
    services: { backedUp: [], failed: [] },
    targets: {},
  };

  let config;
  let targets;
  try {
    config = loadConfig(stackDir);
    targets = localOnly ? [] : openTargets(config, stackDir);
  } catch (err) {
    errors.push(err.message);
    return finish(stackDir, status, { alertUrl: alertUrlOfBrokenConfig(stackDir), heartbeatUrl: null });
  }

  if (config.targets.length === 0 && !localOnly) {
    errors.push(
      `no BACKUP_TARGETS in ${config.file} — snapshots stay on this host's disk and will not survive it. ` +
        `Run: node ${join(HERE, 'backup.mjs')} setup ${stackDir}`,
    );
  }

  let work;
  try {
    work = openWorkDir(config, stackDir, stack);
    const workDir = work.path;
    const bundle = join(workDir, 'bundle');
    mkdirSync(join(bundle, 'services'), { recursive: true });
    const snap = await snapshotContainers(stackDir, join(bundle, 'services'), stamp, config.keepLocal);
    status.services = { backedUp: snap.done, failed: snap.failed.map((f) => f.svc) };
    for (const { svc, why } of snap.failed) errors.push(`snapshot of ${svc} failed: ${why}`);
    if (snap.done.length === 0) {
      throw new BackupError('nothing was backed up — is the stack running? (docker compose ps)');
    }

    if (targets.length > 0) {
      const stackFiles = copyStackFiles(stackDir, join(bundle, 'stack'));
      writeFileSync(
        join(bundle, 'manifest.json'),
        `${JSON.stringify(
          { format: ARCHIVE_FORMAT, stack, createdAt: now.toISOString(), host: hostname(), services: snap.done, failed: status.services.failed, stackFiles },
          null,
          2,
        )}\n`,
      );
      const tarball = join(workDir, 'archive.tar.gz');
      await sh('tar', ['-czf', tarball, '-C', bundle, '.']);
      rmSync(bundle, { recursive: true, force: true });

      const name = archiveName(stack, now);
      const archive = join(workDir, name);
      await encryptFile(tarball, archive, config.passphrase);
      rmSync(tarball);
      status.archive = { name, bytes: statSync(archive).size };
      log(`archive ${name} (${(statSync(archive).size / 1024 / 1024).toFixed(1)} MiB, encrypted)`);

      for (const { spec, target } of targets) {
        const result = { label: target.label, uploaded: false, kept: [], removed: [] };
        status.targets[spec] = result;
        try {
          await target.put(archive, name);
          result.uploaded = true;
          log(`→ ${target.label}`);
        } catch (err) {
          errors.push(`upload to ${target.label} failed: ${err.message}`);
          warn(`FAILED → ${target.label}: ${err.message}`);
          continue;
        }
        try {
          const { keep, remove } = selectRetained(await listArchives(target, stack), config.retention);
          for (const old of remove) {
            await target.remove(old);
            result.removed.push(old);
          }
          result.kept = keep;
          if (remove.length > 0) log(`  ${target.label}: removed ${remove.length} old archive(s), ${keep.length} kept`);
        } catch (err) {
          // The archive is there; only retention failed. Still a failure — the target will fill up.
          errors.push(`retention on ${target.label} failed: ${err.message}`);
        }
      }
    }
  } catch (err) {
    errors.push(err.message);
  } finally {
    work?.close();
  }
  return finish(stackDir, status, config);
}

/**
 * Tell whoever has to know, then record it. In this order: on a full disk the
 * status file cannot be written, and that must not swallow the alert.
 * @param {BackupStatus} status
 * @returns {Promise<BackupStatus>}
 */
async function finish(stackDir, status, { alertUrl, heartbeatUrl }) {
  const { errors, stack } = status;
  status.finishedAt = new Date().toISOString();
  status.ok = errors.length === 0;
  if (status.ok) {
    // First here: a run whose outcome cannot be recorded is not a clean one.
    try {
      writeStatus(stackDir, status);
    } catch (err) {
      errors.push(`backup-status.json could not be written: ${err.message}`);
      status.ok = false;
    }
  }

  if (status.ok) {
    log(`done ${status.finishedAt}: ${status.services.backedUp.join(' ')}`);
    if (heartbeatUrl) {
      await fetch(heartbeatUrl, { signal: AbortSignal.timeout(15_000) }).catch((err) =>
        warn(`heartbeat ping failed: ${err.message}`),
      );
    }
  } else {
    for (const e of errors) warn(`ERROR: ${e}`);
    if (alertUrl) {
      const text = `0815 backup FAILED for "${stack}" on ${hostname()}: ${errors.join('; ')}`;
      await postJson(alertUrl, { text, message: text, stack, host: hostname(), status: 'failed', errors, at: status.finishedAt }).catch(
        (err) => warn(`alert could not be sent to BACKUP_ALERT_URL: ${err.message}`),
      );
    }
    await notifyOps(stackDir, status.services.backedUp.length === 0 ? 'Nightly backup did not run' : 'Nightly backup failed', errors.join('; '));
    try {
      writeStatus(stackDir, status);
    } catch (err) {
      warn(`backup-status.json could not be written: ${err.message}`);
    }
  }
  return status;
}

/**
 * Tell the stack's administrators' phones too, through PS-03 when the stack
 * has it (platform/ps-03-notification-hub/scripts/ops-event.mjs → its ops
 * recipients, by push or mail). Best-effort: the log, exit code and
 * BACKUP_ALERT_URL stay the primary signal, and a stack without PS-03 — or
 * with PS-03 down, the likely reason the backup failed — just skips this.
 */
async function notifyOps(stackDir, title, detail) {
  let running;
  try {
    running = serviceLines(await compose(stackDir, ['ps', '--services', '--status', 'running']));
  } catch {
    return;
  }
  for (const svc of running) {
    try {
      await compose(stackDir, ['exec', '-T', svc, 'node', '-e', 'process.exit(require("fs").existsSync("scripts/ops-event.mjs") ? 0 : 1)']);
    } catch {
      continue;
    }
    await compose(stackDir, ['exec', '-T', svc, 'node', 'scripts/ops-event.mjs', 'backup-failed', title, detail]).catch((err) =>
      warn(`administrators could not be notified through ${svc}: ${err.message}`),
    );
    return;
  }
}

// ── check / list / verify ────────────────────────────────────────────────────

export async function checkConfig(stackDir, { testAlert = false } = {}) {
  const config = loadConfig(stackDir);
  const problems = [];
  console.log(`Backup configuration of ${resolve(stackDir)}`);
  console.log(`  file        ${config.file}${config.fileExists ? '' : '  (missing — run `setup`)'}`);
  console.log(`  retention   ${config.retention.daily} daily, ${config.retention.weekly} weekly, ${config.retention.monthly} monthly; ${config.keepLocal} on each volume`);
  console.log(`  alert       ${config.alertUrl ?? '(none — failures only show in the log)'}`);
  console.log(`  heartbeat   ${config.heartbeatUrl ?? '(none — a backup that never runs goes unnoticed)'}`);
  if (config.targets.length === 0) problems.push('no BACKUP_TARGETS: nothing leaves this host');
  if (config.targets.length === 1) console.log('  note        one target; a second one in another building is what survives a fire or a burglary');

  for (const spec of config.targets) {
    try {
      const target = openTarget(spec, { env: config.env, stackDir });
      await target.check();
      const count = (await listArchives(target, stackNameOf(stackDir))).length;
      console.log(`  ✓ ${target.label} — writable, ${count} archive(s) of this stack`);
    } catch (err) {
      console.log(`  ✗ ${spec} — ${err.message}`);
      problems.push(`${spec}: ${err.message}`);
    }
  }
  if (testAlert) {
    if (!config.alertUrl) problems.push('--test-alert given but BACKUP_ALERT_URL is empty');
    else {
      const text = `0815 backup: test alert from ${hostname()} — if you read this, failures will reach you.`;
      await postJson(config.alertUrl, { text, message: text, status: 'test' })
        .then(() => console.log('  ✓ test alert sent'))
        .catch((err) => problems.push(`test alert failed: ${err.message}`));
    }
  }
  if (problems.length > 0) {
    throw new BackupError(`configuration is not ready:\n  - ${problems.join('\n  - ')}`);
  }
  console.log('Ready.');
}

async function listAll(stackDir) {
  const config = loadConfig(stackDir);
  const stack = stackNameOf(stackDir);
  for (const { target } of openTargets(config, stackDir)) {
    const archives = await listArchives(target, stack);
    console.log(`${target.label}: ${archives.length} archive(s)`);
    for (const a of archives) console.log(`  ${a.name}   ${a.date.toISOString()}`);
  }
}

/** Fetch an archive, decrypt it and unpack it into `dest`. Returns its manifest. */
async function fetchArchive(config, target, name, workDir, dest) {
  const enc = join(workDir, name);
  const tarball = join(workDir, 'archive.tar.gz');
  await target.get(name, enc);
  await decryptFile(enc, tarball, config.passphrase);
  rmSync(enc);
  mkdirSync(dest, { recursive: true });
  await sh('tar', ['-xzf', tarball, '-C', dest]);
  rmSync(tarball);
  const manifest = JSON.parse(readFileSync(join(dest, 'manifest.json'), 'utf8'));
  if (manifest.format !== ARCHIVE_FORMAT) throw new BackupError(`archive format ${manifest.format} is not one this tool reads`);
  return manifest;
}

/**
 * What is wrong with an unpacked database, or null. SQLite reads it itself, a
 * page at a time: a flipped page passes every check of the archive around it,
 * and a file past 2 GiB does not fit into one Buffer.
 */
async function damageOf(file) {
  const { DatabaseSync } = await import('node:sqlite').catch(() => {
    throw new BackupError(`checking databases needs Node 22.13 or newer, this is ${process.version}`);
  });
  let db;
  try {
    db = new DatabaseSync(file);
    const rows = db.prepare('PRAGMA integrity_check(5)').all().map((r) => String(r.integrity_check));
    return rows.length === 1 && rows[0] === 'ok' ? null : `is damaged: ${rows.join('; ')}`;
  } catch (err) {
    return `is not a readable SQLite database: ${err.message}`;
  } finally {
    db?.close();
  }
}

/**
 * The restore drill: the newest archive on every target is fetched,
 * decrypted and unpacked, every service of the stack must be in it, and every
 * database is opened and checked page by page. Proves the passphrase, the
 * target, the archive and the data all work — worth a cron line of its own
 * (weekly), because an untested backup is a hope.
 */
export async function verifyBackups(stackDir) {
  const config = loadConfig(stackDir);
  const stack = stackNameOf(stackDir);
  const problems = [];
  for (const { target } of openTargets(config, stackDir)) {
    const [newest] = await listArchives(target, stack).catch((err) => {
      problems.push(`${target.label}: ${err.message}`);
      return [];
    });
    if (!newest) {
      problems.push(`${target.label}: no archive of "${stack}"`);
      continue;
    }
    const work = openWorkDir(config, stackDir, stack);
    const dest = join(work.path, 'verify');
    try {
      const manifest = await fetchArchive(config, target, newest.name, work.path, dest);
      const missing = (await expectedServices(stackDir)).filter((svc) => !manifest.services.includes(svc));
      if (missing.length > 0) problems.push(`${target.label}: ${newest.name} lacks ${missing.join(', ')}`);
      const ageHours = (Date.now() - newest.date.getTime()) / 3_600_000;
      let dbs = 0;
      for (const svc of manifest.services) {
        const dir = join(dest, 'services', svc);
        const db = readdirSync(dir).find((n) => /^backup-.*\.db$/.test(n));
        if (!db) throw new BackupError(`${svc} has no database snapshot`);
        const damage = await damageOf(join(dir, db));
        if (damage) throw new BackupError(`${svc}/${db} ${damage}`);
        dbs++;
      }
      if (!existsSync(join(dest, 'stack', '.env'))) problems.push(`${target.label}: ${newest.name} carries no .env`);
      console.log(`  ✓ ${target.label}: ${newest.name} — decrypts, ${dbs} sound database(s), ${ageHours.toFixed(1)} h old`);
      if (ageHours > 36) problems.push(`${target.label}: newest archive is ${ageHours.toFixed(0)} h old — is the nightly job running?`);
    } catch (err) {
      problems.push(`${target.label}: ${newest.name}: ${err.message}`);
      console.log(`  ✗ ${target.label}: ${err.message}`);
    } finally {
      work.close();
    }
  }
  if (problems.length > 0) throw new BackupError(`verification failed:\n  - ${problems.join('\n  - ')}`);
}

// ── restore ──────────────────────────────────────────────────────────────────

/**
 * Who has to be erased again after an archive from `archiveDate` was put back:
 * a backup from before an erasure brings the person back, and nobody notices.
 * `erasures.txt` in the stack folder is the list the operator keeps — outside
 * the databases, because they are what is being overwritten. One per line:
 * the day, then who and where. A line that starts with no day counts as well:
 * one too many is a look, one too few is a person who was promised to be gone.
 */
export function erasuresToRepeat(stackDir, archiveDate) {
  const file = join(stackDir, 'erasures.txt');
  if (!existsSync(file)) return [];
  const day = archiveDate.toISOString().slice(0, 10);
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .filter((line) => !/^\d{4}-\d{2}-\d{2}\b/.test(line) || line.slice(0, 10) >= day);
}

/**
 * Bring an archive back. Without --apply it only unpacks into
 * <stack>/restore-<stamp>/ and, on an empty stack folder (the new-host case),
 * puts the stack's files (.env, compose file …) in place — nothing running is
 * touched. With --apply --yes it also stops the stack, writes every service's
 * snapshot into its volume and starts the stack again.
 */
export async function restore(stackDir, { archive, from, apply = false, yes = false } = {}) {
  if (apply && !yes) {
    throw new BackupError('--apply overwrites the live databases of this stack with the archive; add --yes to confirm');
  }
  const unlock = apply ? lockStack(stackDir) : () => {};
  try {
    return await restoreFrom(stackDir, { archive, from, apply });
  } finally {
    unlock();
  }
}

/**
 * What the restored stack does not know. Everything between the archive and
 * now left the house without it: the next invoice would get a number a customer
 * already holds, and a payment run the bank has would look unsent.
 */
function lostSince(date) {
  return (
    `the archive is from ${date.toISOString().slice(0, 16).replace('T', ' ')} UTC, and what went out after that is not in it — ` +
    'move the number ranges past the last number sent, compare payment runs with the bank statement, enter the missing documents ' +
    '(docs/BACKUP-RESTORE.md, "What the archive does not know")'
  );
}

/** Everything that can be known to fail is looked at while the stack still runs. */
async function checkBeforeApply(stackDir, dest, manifest) {
  const problems = [];
  const defined = serviceLines(await compose(stackDir, ['config', '--services']));
  for (const svc of manifest.services) {
    if (!defined.includes(svc)) problems.push(`${svc} is in the archive, but not in this stack's docker-compose.yml`);
    const dir = join(dest, 'services', svc);
    const db = existsSync(dir) ? readdirSync(dir).find((n) => /^backup-.*\.db$/.test(n)) : undefined;
    if (!db) {
      problems.push(`${svc} has no database snapshot in the archive`);
      continue;
    }
    const damage = await damageOf(join(dir, db));
    if (damage) problems.push(`${svc}/${db} ${damage}`);
  }
  if (problems.length > 0) throw new BackupError(`not restored, the stack was not touched:\n  - ${problems.join('\n  - ')}`);
}

/** Folders to enter and files to read, for everybody; never to write. */
function openForReading(path) {
  const isDir = statSync(path).isDirectory();
  chmodSync(path, isDir ? 0o755 : 0o644);
  if (isDir) for (const name of readdirSync(path)) openForReading(join(path, name));
}

/**
 * One service could not be restored. Half a stack from yesterday and half from
 * today is worse than either, so those already written go back to what they
 * were and the stack starts as it was. Where that is not possible — a fresh
 * host has nothing to go back to — it stays off, and this says who holds what.
 */
async function undoRestore(stackDir, step, touched, failed, cause) {
  warn(`FAILED: ${failed} — ${cause.message}`);
  const state = [];
  for (const svc of touched) {
    await step(svc, 'undo').then(
      () => log(`${svc}: back to its data from before`),
      // The sentence of the script inside, without the docker command around it.
      (err) => state.push(`${svc}: ${err.message.trim().split('\n').pop().replace(/^docker .*? failed: /, '')}`),
    );
  }
  if (state.length === 0) {
    await compose(stackDir, ['up', '-d'], { inherit: true });
    throw new BackupError(`${failed} could not be restored: ${cause.message}. Every service has its data from before, and the stack runs again.`);
  }
  throw new BackupError(
    `${failed} could not be restored: ${cause.message}. The stack stays stopped, because not every service could go back to data it had before:\n  - ${state.join('\n  - ')}\n` +
      'Do not start it. Mend the cause and run the same restore again: it writes every service anew.',
  );
}

async function restoreFrom(stackDir, { archive, from, apply }) {
  const config = loadConfig(stackDir);
  const stack = stackNameOf(stackDir);
  const all = openTargets(config, stackDir);
  if (all.length === 0) throw new BackupError(`no BACKUP_TARGETS in ${config.file} to restore from`);
  const chosen = from ? all.find((t) => t.spec === from || t.target.label === from) : all[0];
  if (!chosen) throw new BackupError(`${from} is not one of BACKUP_TARGETS (${all.map((t) => t.spec).join(', ')})`);

  const archives = await listArchives(chosen.target, stack);
  const pick = !archive || archive === 'latest' ? archives[0] : archives.find((a) => a.name === archive);
  if (!pick) {
    throw new BackupError(
      archive ? `${archive} is not on ${chosen.target.label}` : `no archive of "${stack}" on ${chosen.target.label}`,
    );
  }
  const dest = join(stackDir, `restore-${stampOf(pick.date)}`);
  rmSync(dest, { recursive: true, force: true });
  const work = openWorkDir(config, stackDir, stack);
  log(`fetching ${pick.name} from ${chosen.target.label}`);
  let manifest;
  try {
    manifest = await fetchArchive(config, chosen.target, pick.name, work.path, dest);
  } finally {
    work.close();
  }
  log(`unpacked into ${dest} (${manifest.services.length} service(s))`);

  // New host: the stack folder holds only backup.env. Put the stack back.
  const placed = [];
  for (const name of readdirSync(join(dest, 'stack'))) {
    if (existsSync(join(stackDir, name))) continue;
    cpSync(join(dest, 'stack', name), join(stackDir, name), { recursive: true });
    placed.push(name);
  }
  if (placed.length > 0) log(`put back ${placed.join(', ')}`);
  if (existsSync(join(stackDir, '.env'))) chmodSync(join(stackDir, '.env'), 0o600);
  const kept = readdirSync(join(dest, 'stack')).filter((n) => !placed.includes(n));
  if (kept.length > 0) log(`kept the existing ${kept.join(', ')} — the archived copies are in ${join(dest, 'stack')}`);

  if (!apply) {
    log(`nothing running was changed. To write the data into the stack: … restore ${stackDir} --archive ${pick.name} --apply --yes`);
    log(`before you do: ${lostSince(pick.date)}`);
    return { dest, manifest, applied: false };
  }
  await checkBeforeApply(stackDir, dest, manifest);

  // The snapshots are read inside the containers by a user who is not root.
  // The folder around them stays private: they are the company's data.
  chmodSync(dest, 0o700);
  openForReading(join(dest, 'services'));

  log('stopping the stack');
  await compose(stackDir, ['stop'], { inherit: true });
  try {
    // `create` makes containers and volumes exist on a fresh host without starting
    // anything — and builds or pulls what is missing, before any data is touched.
    await compose(stackDir, ['create'], { inherit: true });
  } catch (err) {
    await compose(stackDir, ['start'], { inherit: true }).catch(() => {});
    throw new BackupError(`nothing was restored, the data is untouched — the containers could not be created: ${err.message}`);
  }
  // Not `--entrypoint`: the image's own hands the volume to the service's user
  // and becomes it, so what is restored belongs to whoever has to write it.
  const step = (svc, what) =>
    compose(stackDir, [
      'run', '--rm', '--no-deps', '-T',
      '-v', `${join(resolve(dest), 'services', svc)}:/restore:ro`,
      '-e', 'RESTORE_FROM=/restore',
      svc, 'node', '-e', RESTORE, what,
    ], { inherit: true });
  /** @type {string[]} */
  const done = [];
  for (const svc of manifest.services) {
    log(`restoring ${svc}`);
    try {
      await step(svc, 'apply');
    } catch (err) {
      await undoRestore(stackDir, step, [...done, svc], svc, err);
    }
    done.push(svc);
  }
  for (const svc of done) {
    await step(svc, 'keep').catch((err) =>
      warn(`${svc} is restored, but its data from before is still on the volume (data.db.before-restore): ${err.message}`),
    );
  }
  log('starting the stack — pending migrations apply on boot');
  await compose(stackDir, ['up', '-d'], { inherit: true });
  log(`restored ${pick.name}. Check the services' /api/health, then delete ${dest}.`);
  log(`NOW, before anybody works in it: ${lostSince(pick.date)}`);
  const repeat = erasuresToRepeat(stackDir, pick.date);
  if (repeat.length > 0) {
    log(`ERASE AGAIN — this archive is from before these erasures, so the people are back:`);
    for (const line of repeat) log(`  ${line}`);
  } else {
    log('if anybody was erased after this archive was made, erase them again (docs/BACKUP-RESTORE.md, "Erasures")');
  }
  return { dest, manifest, applied: true, eraseAgain: repeat };
}

// ── setup ────────────────────────────────────────────────────────────────────

/**
 * Ask where backups should go and write backup.env. Existing values are the
 * defaults, so running it again to add a second target changes nothing else.
 */
async function setup(stackDir, { check = true } = {}) {
  const file = join(stackDir, CONFIG_FILE);
  const current = existsSync(file) ? parseEnvFile(readFileSync(file, 'utf8')) : {};
  const values = { ...KEYS, ...current };
  // A line queue rather than rl.question(): with answers piped in (a script,
  // a here-doc) readline emits every line at once, and question() would miss
  // the ones that arrived before it asked — then hang, or exit silently.
  const rl = createInterface({ input: process.stdin });
  /** @type {string[]} */
  const lines = [];
  /** @type {((line: string | null) => void)[]} */
  const waiting = [];
  let closed = false;
  rl.on('line', (line) => (waiting.length > 0 ? waiting.shift()?.(line) : lines.push(line)));
  rl.on('close', () => {
    closed = true;
    for (const w of waiting.splice(0)) w(null);
  });
  /** @returns {Promise<string>} */
  const ask = async (q, def = '') => {
    process.stdout.write(def ? `${q} [${def}]: ` : `${q}: `);
    const line =
      lines.length > 0 ? lines.shift() : closed ? null : await new Promise((r) => waiting.push(r));
    if (line === null || line === undefined) throw new BackupError('setup: input ended before every question was answered');
    if (!process.stdin.isTTY) process.stdout.write(`${line}\n`);
    return line.trim() || def;
  };

  try {
    console.log(`\nBackup setup for ${resolve(stackDir)}\n`);
    const targets = values.BACKUP_TARGETS.split(/\s+/).filter((t) => t && t !== 'FILL-ME-IN');
    if (targets.length > 0) {
      console.log(`Current targets:\n${targets.map((t) => `  - ${t}`).join('\n')}`);
      if ((await ask('Keep them? (y/n)', 'y')).toLowerCase().startsWith('n')) targets.length = 0;
    }
    for (;;) {
      if (targets.length > 0 && !(await ask('Add another target? (y/n)', 'n')).toLowerCase().startsWith('y')) break;
      console.log(`
Where should backups go?
  1) a NAS share mounted on this host (SMB/NFS), or a USB disk
  2) a NAS or server over SSH/SFTP
  3) S3-compatible storage (Hetzner, Wasabi, IONOS, AWS, MinIO on the NAS …)`);
      const kind = await ask('Choice', '1');
      if (kind === '1') {
        console.log('  Mount the share first (e.g. /etc/fstab: //nas.local/backup /mnt/nas cifs credentials=…,_netdev 0 0).');
        targets.push(await ask('  Folder on the mounted share', '/mnt/nas/0815-backups'));
      } else if (kind === '2') {
        const host = await ask('  NAS host name or IP', 'nas.local');
        const user = await ask('  Account', 'backup');
        const port = await ask('  SSH port', '22');
        const path = await ask('  Folder on the NAS', '/backups/0815');
        console.log(`  The host key must be known first, on this host: ssh-keyscan ${port === '22' ? '' : `-p ${port} `}${host} >> ~/.ssh/known_hosts — and compare its fingerprint with the NAS.`);
        values.BACKUP_SFTP_IDENTITY = await ask('  Private key file (empty = ~/.ssh default)', values.BACKUP_SFTP_IDENTITY);
        targets.push(`sftp://${encodeURIComponent(user)}@${host}${port === '22' ? '' : `:${port}`}/${path.replace(/^\/+/, '')}`);
      } else if (kind === '3') {
        const bucket = await ask('  Bucket');
        const prefix = await ask('  Folder in the bucket', stackNameOf(stackDir));
        values.BACKUP_S3_ENDPOINT = await ask('  Endpoint URL (empty = AWS)', values.BACKUP_S3_ENDPOINT);
        values.BACKUP_S3_REGION = await ask('  Region', values.BACKUP_S3_REGION || 'eu-central-1');
        values.BACKUP_S3_ACCESS_KEY_ID = await ask('  Access key id', values.BACKUP_S3_ACCESS_KEY_ID);
        values.BACKUP_S3_SECRET_ACCESS_KEY = await ask('  Secret access key', values.BACKUP_S3_SECRET_ACCESS_KEY);
        targets.push(`s3://${bucket}/${prefix}`.replace(/\/+$/, ''));
      } else {
        console.log('  Please answer 1, 2 or 3.');
      }
    }
    values.BACKUP_TARGETS = targets.join(' ');

    if (!values.BACKUP_PASSPHRASE || values.BACKUP_PASSPHRASE === 'FILL-ME-IN') {
      values.BACKUP_PASSPHRASE = randomBytes(24).toString('base64url');
      console.log(`\nGenerated a passphrase:\n\n    ${values.BACKUP_PASSPHRASE}\n\nStore it OUTSIDE this host now (password manager, safe). Without it no backup can be opened.`);
    }
    values.BACKUP_ALERT_URL = await ask('\nURL to POST to when a backup fails (empty = none)', values.BACKUP_ALERT_URL);
    values.BACKUP_HEARTBEAT_URL = await ask('URL to ping after each successful backup (empty = none)', values.BACKUP_HEARTBEAT_URL);
  } finally {
    rl.close();
  }

  writeFileSync(file, renderConfig(values), { mode: 0o600 });
  chmodSync(file, 0o600);
  console.log(`\nWrote ${file}.`);
  if (check) {
    console.log('Testing it:\n');
    await checkConfig(stackDir);
  }
  // A stack on release images has a script of its own; HERE is inside its container.
  const own = join(resolve(stackDir), 'backup.sh');
  const job = existsSync(own) ? `${own} run` : `${join(HERE, 'backup.sh')} ${resolve(stackDir)}`;
  console.log(`\nSchedule the nightly run (crontab -e):\n  0 2 * * *  ${job} >> ${join(resolve(stackDir), 'backup.log')} 2>&1`);
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const USAGE = `usage: node deploy/backup.mjs <command> <stack-dir> [options]

  setup    ask where backups go, write backup.env, test it [--no-check]
  check    validate backup.env and test every target   [--test-alert]
  run      snapshot, encrypt, upload, apply retention  [--local-only]
  list     archives on every target
  verify   fetch, decrypt and inspect the newest archive on every target
  restore  fetch an archive and unpack it beside the stack
           [--archive NAME|latest] [--from TARGET] [--apply --yes]`;

export function parseCli(argv) {
  const [command, ...rest] = argv;
  const opts = { command, stackDir: null, flags: {} };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--archive' || a === '--from') opts.flags[a.slice(2)] = rest[++i];
    else if (a.startsWith('--')) opts.flags[a.slice(2)] = true;
    else if (!opts.stackDir) opts.stackDir = a;
    else throw new BackupError(`unexpected argument ${a}`);
  }
  if (!opts.stackDir && command && !/^(--)?help$/.test(command)) throw new BackupError(`which stack? ${command} <stack-dir>`);
  opts.stackDir = resolve(opts.stackDir ?? '.');
  return opts;
}

async function main(argv) {
  const { command, stackDir, flags } = parseCli(argv);
  if (!existsSync(stackDir)) throw new BackupError(`${stackDir} does not exist`);
  switch (command) {
    case 'setup':
      // backup.sh checks in a container of its own: this one was started before
      // anybody had named the folders and keys it would have to see.
      return setup(stackDir, { check: flags['no-check'] !== true });
    case 'check':
      return checkConfig(stackDir, { testAlert: flags['test-alert'] === true });
    case 'run': {
      const status = await runBackup(stackDir, { localOnly: flags['local-only'] === true });
      if (!status.ok) process.exitCode = 1;
      return;
    }
    case 'list':
      return listAll(stackDir);
    case 'verify':
      return verifyBackups(stackDir);
    case 'restore':
      await restore(stackDir, { archive: flags.archive, from: flags.from, apply: flags.apply === true, yes: flags.yes === true });
      return;
    default:
      console.log(USAGE);
      if (command && command !== 'help' && command !== '--help') process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    if (err instanceof BackupError || err instanceof ConfigError || err instanceof TargetError) {
      console.error(`backup: ${err.message}`);
      process.exit(1);
    }
    throw err;
  });
}
