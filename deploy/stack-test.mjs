#!/usr/bin/env node
/**
 * Run a generated stack from its RELEASE IMAGES under Docker and prove what an
 * operator relies on: it comes up healthy, a backup brings the data back after
 * the volumes are gone, and an update from the previous release keeps it.
 *
 *   node deploy/stack-test.mjs --image-version 1.2.0 --build
 *   node deploy/stack-test.mjs --image-version 1.2.0 --from-version 1.1.0
 *   node deploy/stack-test.mjs --image-version 1.2.0 --offline
 *
 * `smoke-stack.mjs` boots the sources as processes; this boots what a customer
 * actually pulls — the Dockerfiles, the healthchecks, the volumes, the compose
 * file provision.mjs writes and backup.mjs's `docker compose exec`/`run`. A
 * release whose images do not start, or whose backup cannot be restored, is
 * caught here and not on a customer's host. CI runs it before any image is
 * pushed (.github/workflows/images.yml).
 *
 * The data it checks is MOD-03's: a product written through the API, signed in
 * through PS-01 as the first owner the generated .env names — so a restore that brought back the identity service but not
 * the module (or the other way round) fails. Steps:
 *
 *   1. provision a stack on --from-version (or --image-version) and start it;
 *   2. write product A;
 *   3. with --from-version: back up, re-provision on --image-version with
 *      --keep-secrets, start, and find A — the update path the stack README
 *      prescribes, migrations applied on boot;
 *   4. back up, write product B, delete every volume, restore the archive,
 *      and find A but not B — the data came out of the archive, not a volume.
 *
 * With --offline the stack is the company-network one installed without
 * internet (docs/NETWORK.md): provisioned --offline, its images packed into a
 * bundle with deploy/bundle.mjs, every one of them removed from Docker, and
 * loaded back only through the bundle's load.sh — so an image the bundle
 * forgot, or a compose file that still pulls, fails here.
 *
 * Every backup and restore goes through the stack's own backup.sh, which runs
 * backup.mjs from the release's setup image: a customer host has no Node.
 *
 * Needs Docker with Compose v2, and Node for this script only — not on the
 * stack's side. Exits non-zero naming the step that failed, after printing
 * the containers' state and their last log lines.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMatrix, imageRef, SETUP_IMAGE, VERSION } from './images.mjs';
import { parseDotEnv } from './provision.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

/** The module whose data is checked; anything in --modules comes on top. */
export const DATA_MODULE = 'mod-03-inventory-management';

/** Compose reads this file beside docker-compose.yml on every call — backup.mjs's included. */
export const OVERRIDE_FILE = 'docker-compose.override.yml';

const USAGE = `Usage:
  node deploy/stack-test.mjs previous <version>      # the release to update from, by git tags
  node deploy/stack-test.mjs --image-version <v> [--from-version <v>] [--build]
                             [--image-registry <r>] [--modules <id,...>] [--port <n>] [--keep]

  --image-version   The release to test (images must exist locally or be pullable).
  --from-version    Start on this older release and update to --image-version.
  --build           Build the --image-version images of the stack from this checkout first.
  --modules         Modules besides ${DATA_MODULE}.
  --port            Host port (127.0.0.1) the data module is published on. Default 18003.
  --offline         Install without internet: from a bundle, every image removed first.
  --keep            Leave the stack running and its folder in place.`;

export class StackTestError extends Error {}

export function parseArgs(argv) {
  const opts = { version: null, from: null, registry: undefined, modules: [DATA_MODULE], build: false, keep: false, offline: false, port: 18003 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new StackTestError(`${arg} needs a value`);
      return v;
    };
    if (arg === '--image-version') opts.version = value().replace(/^v/, '');
    else if (arg === '--from-version') opts.from = value().replace(/^v/, '');
    else if (arg === '--image-registry') opts.registry = value();
    else if (arg === '--modules') opts.modules = [DATA_MODULE, ...value().split(',').map((s) => s.trim()).filter((s) => s && s !== DATA_MODULE)];
    else if (arg === '--port') opts.port = Number(value());
    else if (arg === '--build') opts.build = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--offline') opts.offline = true;
    else if (arg === '--help') return { help: true };
    else throw new StackTestError(`unknown argument ${arg}`);
  }
  if (!opts.version) throw new StackTestError('--image-version is required');
  for (const v of [opts.version, opts.from].filter(Boolean)) {
    if (!VERSION.test(v)) throw new StackTestError(`"${v}" is not a version like 1.2.0`);
  }
  // An update offline is the same load of another bundle; one path per run keeps the failure readable.
  if (opts.offline && opts.from) throw new StackTestError('--offline tests a fresh install; run the update test without it');
  if (opts.from === opts.version) throw new StackTestError('--from-version must differ from --image-version');
  if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535) throw new StackTestError('--port must be 1024–65535');
  return opts;
}

/** Every image a provisioned stack runs, from its manifest.json. */
export function imagesOf(manifest) {
  const ids = [...manifest.services.map((s) => s.id), ...manifest.modules.map((m) => m.id)];
  return ids.map((id) => ({ id, ref: imageRef(id, manifest.images) }));
}

/**
 * What the test changes about a generated stack, and nothing else:
 *  - Caddy stays off: it would ask Let's Encrypt for certificates of a domain
 *    nobody owns. The modules are what is under test, not the proxy.
 *  - The data module is published on 127.0.0.1 so the test can call its API.
 *  - Healthchecks run every 3 s instead of 30 s, so `up --wait` does not sit
 *    out a production interval before it believes a container is healthy.
 */
export function renderOverride(manifest, { port }) {
  const data = manifest.modules.find((m) => m.id === DATA_MODULE);
  if (!data) throw new StackTestError(`the stack has no ${DATA_MODULE}`);
  const lines = ['# Written by deploy/stack-test.mjs — a test stack, not a customer one.', 'services:', '  caddy:', '    profiles: ["off"]'];
  for (const name of [...manifest.services.map((s) => s.composeName), ...manifest.modules.map((m) => m.subdomain)]) {
    lines.push(`  ${name}:`, '    healthcheck:', '      interval: 3s', '      start_period: 60s');
    if (name === data.subdomain) lines.push('    ports:', `      - "127.0.0.1:${port}:${data.port}"`);
  }
  return `${lines.join('\n')}\n`;
}

/** backup.env pointed at a folder beside the stack — the same disk, on purpose here. */
export function withBackupTarget(backupEnv, folder) {
  return backupEnv
    .replace(/^BACKUP_TARGETS=.*$/m, `BACKUP_TARGETS=${folder}`)
    .replace(/^BACKUP_ALLOW_SAME_DISK=.*$/m, 'BACKUP_ALLOW_SAME_DISK=yes');
}

/**
 * The release a tag-triggered run updates from: the highest version below
 * `version` among the repository's v* tags. Pre-releases are skipped — a
 * customer updates from what was released — and null means "first release".
 */
export function previousRelease(tags, version) {
  const parse = (v) => v.split('-')[0].split('.').map(Number);
  const below = (a, b) => {
    const [x, y] = [parse(a), parse(b)];
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
    return false;
  };
  const released = tags
    .map((t) => t.trim().replace(/^v/, ''))
    .filter((v) => VERSION.test(v) && !v.includes('-') && below(v, version));
  released.sort((a, b) => (below(a, b) ? 1 : -1));
  return released[0] ?? null;
}

/**
 * `docker compose ps --format json`: one object per line since Compose 2.21,
 * one array before — both appear on CI runners and on customer hosts.
 */
export function parsePs(text) {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  if (trimmed.startsWith('[')) return JSON.parse(trimmed);
  return trimmed.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

// ── Running it ───────────────────────────────────────────────────────────────

function step(what) {
  console.log(`\n▶ ${what}`);
}

function run(cmd, args, { cwd = ROOT, quiet = false } = {}) {
  const result = spawnSync(cmd, args, { cwd, stdio: quiet ? 'pipe' : 'inherit', encoding: 'utf8' });
  if (result.error) throw new StackTestError(`${cmd}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new StackTestError(`${cmd} ${args.slice(0, 4).join(' ')} … exited ${result.status}${quiet ? `\n${result.stderr}` : ''}`);
  }
  return result.stdout ?? '';
}

const compose = (dir, args, opts) => run('docker', ['compose', ...args], { cwd: dir, ...opts });

function provision(dir, opts, version, { again = false } = {}) {
  run(process.execPath, [
    join(HERE, 'provision.mjs'),
    '--customer', 'stacktest',
    ...(opts.offline
      ? ['--domain', 'stacktest.example.internal', '--network', 'internal', '--tls', 'internal', '--offline']
      : ['--domain', 'stacktest.example.test', '--acme-email', 'ops@example.test']),
    '--modules', opts.modules.join(','),
    '--image-version', version,
    ...(opts.registry ? ['--image-registry', opts.registry] : []),
    '--out', dir,
    ...(again ? ['--force', '--keep-secrets'] : []),
  ]);
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  writeFileSync(join(dir, OVERRIDE_FILE), renderOverride(manifest, opts));
  return manifest;
}

/** The setup image of the stack's release: what its backup.sh runs. */
const setupRefOf = (manifest) => imageRef(SETUP_IMAGE, { version: manifest.images.version, registry: manifest.images.registry });

function build(manifest) {
  const recipes = new Map(buildMatrix().map((m) => [m.id, m]));
  for (const { id, ref } of [...imagesOf(manifest), { id: SETUP_IMAGE, ref: setupRefOf(manifest) }]) {
    const { dockerfile, arg } = recipes.get(id);
    step(`build ${ref}`);
    run('docker', ['build', '-f', dockerfile, '--build-arg', arg, '--build-arg', `VERSION=${manifest.images.version}`, '-t', ref, '.']);
  }
}

/**
 * The offline install: pack what is on this machine, forget it, and get it
 * back only through the bundle — what a host without a registry has.
 */
function installFromBundle(dir, base) {
  const bundle = join(base, 'bundle');
  step('pack the bundle (bundle.mjs --no-pull: the release images built here)');
  run(process.execPath, [join(HERE, 'bundle.mjs'), 'create', '--stack', dir, '--out', bundle, '--no-pull']);
  const refs = readFileSync(join(bundle, 'images.txt'), 'utf8').trim().split('\n');
  step(`remove all ${refs.length} images from Docker`);
  run('docker', ['image', 'rm', '-f', ...refs], { quiet: true });
  step('load them from the bundle (load.sh)');
  run(join(bundle, 'load.sh'), [dir], { cwd: dir });
}

function up(dir) {
  compose(dir, ['up', '-d', '--wait', '--wait-timeout', '300']);
}

/** Every running container is on `version`'s image — an update that left one behind is no update. */
function assertImages(dir, manifest) {
  const want = new Set(imagesOf(manifest).map((i) => i.ref));
  const running = parsePs(compose(dir, ['ps', '--format', 'json'], { quiet: true })).map((c) => c.Image);
  const ours = running.filter((ref) => ref.startsWith(`${manifest.images.registry}-`));
  const problems = [
    ...ours.filter((ref) => !want.has(ref)),
    ...[...want].filter((ref) => !ours.includes(ref)).map((ref) => `${ref} (not running)`),
  ];
  if (problems.length > 0) throw new StackTestError(`containers not on ${manifest.images.version}: ${problems.join(', ')}`);
  console.log(`  ✓ ${want.size} containers on ${manifest.images.version}`);
}

/** The first owner PS-01 creates from the generated .env — the same sign-in a customer gets. */
function ownerOf(dir) {
  const env = parseDotEnv(readFileSync(join(dir, '.env'), 'utf8'));
  if (!env.OWNER_EMAIL || !env.PS01_OWNER_PASSWORD) throw new StackTestError('the generated .env names no first owner');
  return { email: env.OWNER_EMAIL, password: env.PS01_OWNER_PASSWORD };
}

/**
 * Nothing of ours runs as root, and what it writes is its own — the two things
 * deploy/run-as-node.mjs is for, and only a real container shows them. After an
 * update from a release that ran as root this also proves the handover.
 */
function assertNotRoot(dir, manifest) {
  const probe =
    'const fs=require("fs");const uid=fs.readFileSync("/proc/1/status","utf8").match(/^Uid:\\s+(\\d+)/m)[1];' +
    'process.stdout.write(uid+" "+fs.statSync(process.env.DATABASE_PATH).uid)';
  for (const name of [...manifest.services.map((s) => s.composeName), ...manifest.modules.map((m) => m.subdomain)]) {
    const said = execFileSync('docker', ['compose', 'exec', '-T', name, 'node', '-e', probe], { cwd: dir, encoding: 'utf8' }).trim();
    if (said !== '1000 1000') throw new StackTestError(`${name}: process and database should belong to uid 1000, got "${said}"`);
  }
}

/**
 * `up --wait` says the container is healthy, which its own healthcheck
 * decides from inside. The published port can lag that by a moment, above
 * all right after a recreate (the first release run failed exactly there,
 * with "fetch failed"), so the host side is waited for too — briefly.
 */
async function waitForHealth(base, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
      if (Date.now() > deadline) throw new StackTestError(`${DATA_MODULE} /api/health answered ${res.status}`);
    } catch (err) {
      if (err instanceof StackTestError) throw err;
      if (Date.now() > deadline) throw new StackTestError(`${DATA_MODULE} is not reachable at ${base}: ${causeOf(err)}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** fetch() says only "fetch failed"; the reason (ECONNREFUSED, ECONNRESET …) is in its cause. */
const causeOf = (err) => [err?.message, err?.cause?.code, err?.cause?.message].filter(Boolean).join(' — ');

async function api(port, owner) {
  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);
  const login = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: owner.email, password: owner.password }),
  });
  if (!login.ok) throw new StackTestError(`sign-in through PS-01 answered ${login.status}: ${await login.text()}`);
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const headers = { 'Content-Type': 'application/json', Cookie: cookie };
  return {
    async create(sku) {
      const res = await fetch(`${base}/api/products`, { method: 'POST', headers, body: JSON.stringify({ sku, name: `Stack test ${sku}` }) });
      if (res.status !== 201) throw new StackTestError(`creating product ${sku} answered ${res.status}: ${await res.text()}`);
      console.log(`  ✓ wrote product ${sku}`);
    },
    async skus() {
      const res = await fetch(`${base}/api/products`, { headers });
      if (!res.ok) throw new StackTestError(`listing products answered ${res.status}`);
      return new Set((await res.json()).products.map((p) => p.sku));
    },
  };
}

async function expectSkus(port, owner, present, absent = []) {
  const skus = await (await api(port, owner)).skus();
  for (const sku of present) if (!skus.has(sku)) throw new StackTestError(`product ${sku} is gone`);
  for (const sku of absent) if (skus.has(sku)) throw new StackTestError(`product ${sku} is still there — the restore did not replace the data`);
  console.log(`  ✓ ${present.join(', ')} there${absent.length ? `, ${absent.join(', ')} not` : ''}`);
}

/**
 * The stack's own backup.sh: backup.mjs in the setup image, with the socket —
 * the way a customer host runs it, with no Node on it.
 */
function backup(dir, command, ...args) {
  run(join(dir, 'backup.sh'), [command, ...args], { cwd: dir });
}

/** The backup container wrote as root; hand the files back so they can be deleted. */
function reclaim(base, manifest) {
  if (!manifest || typeof process.getuid !== 'function') return;
  spawnSync('docker', [
    'run', '--rm', '--user', 'root', '--entrypoint', 'chown',
    '--mount', `type=bind,src=${base},dst=${base}`,
    setupRefOf(manifest), '-R', `${process.getuid()}:${process.getgid()}`, base,
  ], { stdio: 'ignore' });
}

function diagnose(dir) {
  console.error('\n── containers ──');
  spawnSync('docker', ['compose', 'ps', '-a'], { cwd: dir, stdio: 'inherit' });
  console.error('\n── last log lines ──');
  spawnSync('docker', ['compose', 'logs', '--no-color', '--tail', '60'], { cwd: dir, stdio: 'inherit' });
}

async function main(argv) {
  // CI: which release to update from, by this repository's tags; empty when none.
  if (argv[0] === 'previous') {
    const tags = execFileSync('git', ['tag', '--list', 'v*'], { cwd: ROOT, encoding: 'utf8' }).split('\n');
    return console.log(previousRelease(tags, argv[1]) ?? '');
  }
  const opts = parseArgs(argv);
  if (opts.help) return console.log(USAGE);
  execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' });

  const base = mkdtempSync(join(tmpdir(), 'stack-test-'));
  const dir = join(base, 'stack');
  const archives = join(base, 'archives');
  mkdirSync(archives);
  const sku = () => `ST-${randomBytes(3).toString('hex').toUpperCase()}`;
  const [a, b] = [sku(), sku()];
  let ok = false;
  let manifest = null;
  try {
    step(`provision on ${opts.from ?? opts.version}`);
    manifest = provision(dir, opts, opts.from ?? opts.version);
    writeFileSync(join(dir, 'backup.env'), withBackupTarget(readFileSync(join(dir, 'backup.env'), 'utf8'), archives));
    if (opts.build && !opts.from) build(manifest);
    if (opts.offline) installFromBundle(dir, base);

    step('start and wait for every healthcheck');
    up(dir);
    assertImages(dir, manifest);
    await (await api(opts.port, ownerOf(dir))).create(a);

    if (opts.from) {
      step('back up before the update, as the stack README says');
      backup(dir, 'run');
      step(`update to ${opts.version} (--keep-secrets)`);
      manifest = provision(dir, opts, opts.version, { again: true });
      if (opts.build) build(manifest);
      up(dir);
      assertImages(dir, manifest);
      assertNotRoot(dir, manifest);
      await expectSkus(opts.port, ownerOf(dir), [a]);
    }

    step('back up, then lose every volume');
    backup(dir, 'run');
    await (await api(opts.port, ownerOf(dir))).create(b);
    compose(dir, ['down', '-v']);

    step('restore the archive');
    backup(dir, 'restore', '--apply', '--yes');
    up(dir);
    assertNotRoot(dir, manifest);
    await expectSkus(opts.port, ownerOf(dir), [a], [b]);
    ok = true;
    console.log(`\n✓ stack test passed on ${opts.version}${opts.from ? ` (updated from ${opts.from})` : ''}${opts.offline ? ' (installed from a bundle)' : ''}`);
  } catch (err) {
    console.error(`\n✗ ${err instanceof StackTestError ? err.message : causeOf(err)}`);
    diagnose(dir);
    process.exitCode = 1;
  } finally {
    if (opts.keep) console.log(`\nKept: ${dir}`);
    else {
      spawnSync('docker', ['compose', 'down', '-v', '--remove-orphans'], { cwd: dir, stdio: ok ? 'ignore' : 'inherit' });
      reclaim(base, manifest);
      rmSync(base, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`stack-test: ${err.message}`);
    process.exit(err instanceof StackTestError ? 1 : 2);
  });
}
