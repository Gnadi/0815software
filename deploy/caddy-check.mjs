#!/usr/bin/env node
/**
 * Caddy against the Caddyfiles provision.mjs writes, one per certificate
 * source (docs/NETWORK.md) — under Docker, with the image the stack runs.
 *
 *   node deploy/caddy-check.mjs
 *
 * The unit tests compare the rendered text; only Caddy can say whether it
 * accepts it, and only a handshake says whether the certificate it serves is
 * the one the devices will trust. So for every profile `caddy validate`, and
 * for the company-network ones the stack's own compose file starts Caddy
 * (`--no-deps`: no module behind it, a 502 is the expected answer) and a
 * request over HTTPS must succeed trusting exactly the stack's root — and
 * fail trusting only the public ones.
 *
 * Needs Docker with Compose v2 and ports 80/443 on 127.0.0.1 free. CI runs it
 * in .github/workflows/stack.yml; nothing of it is left behind.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { rootCertificates } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { imagesOfStack } from './bundle.mjs';
import { CADDY_ROOT_FILE, CERT_FILE, hostNamesOf, KEY_FILE, parseArgs, planStack, writeStack } from './provision.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'test', 'fixtures', 'certs');
const DOMAIN = 'erp.example.internal';
const MODULES = 'mod-04-invoice-billing,mod-13-offers';

/**
 * The profiles: the internet default (validated only — Let's Encrypt cannot
 * reach a CI runner), the company's own certificate, and Caddy's own
 * authority bound to one address.
 */
export const PROFILES = [
  { name: 'acme', args: ['--domain', 'erp.example.com', '--acme-email', 'ops@example.com'], live: false },
  { name: 'files', args: ['--domain', DOMAIN, '--network', 'internal', '--tls', 'files'], live: true },
  { name: 'internal', args: ['--domain', DOMAIN, '--network', 'internal', '--tls', 'internal', '--bind', '127.0.0.1'], live: true },
];

class CheckError extends Error {}

function run(cmd, args, { cwd, quiet = true } = {}) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: quiet ? 'pipe' : 'inherit' });
  if (res.error) throw new CheckError(`${cmd}: ${res.error.message}`);
  if (res.status !== 0) throw new CheckError(`${cmd} ${args.slice(0, 3).join(' ')} … exited ${res.status}\n${res.stderr ?? ''}${res.stdout ?? ''}`);
  return res.stdout ?? '';
}

/** One HTTPS request to the stack's Caddy on 127.0.0.1, by name, trusting `ca`. */
function fetchOver(host, ca) {
  return new Promise((resolvePromise) => {
    const req = request({ host: '127.0.0.1', port: 443, servername: host, headers: { Host: host }, path: '/', ca, timeout: 10_000 }, (res) => {
      res.resume();
      resolvePromise({ ok: true, status: res.statusCode });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (err) => resolvePromise({ ok: false, error: /** @type {NodeJS.ErrnoException} */ (err).code ?? err.message }));
    req.end();
  });
}


/**
 * Caddy runs as root and writes its CA files for root alone. On a CI runner
 * this script is not root, so the file is read through a container, as the
 * cleanup removes it.
 */
function readAsRoot(dir, file) {
  const r = spawnSync('docker', ['run', '--rm', '-v', `${dir}:/x:ro`, '--entrypoint', 'cat', 'alpine:3.20', `/x/${file}`], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.includes('BEGIN CERTIFICATE') ? r.stdout : '';
}

async function until(what, check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new CheckError(`${what}: not within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function checkProfile(profile, base) {
  const out = join(base, profile.name);
  const options = parseArgs(['--customer', `caddy-${profile.name}`, '--modules', MODULES, '--out', out, ...profile.args]);
  const plan = planStack(options);
  if (profile.name === 'files') {
    // The company's certificate is put there before the stack is written, as the README says.
    mkdirSync(join(out, 'certs'), { recursive: true });
    copyFileSync(join(FIXTURES, 'wildcard.crt'), join(out, CERT_FILE));
    copyFileSync(join(FIXTURES, 'wildcard.key'), join(out, KEY_FILE));
  }
  writeStack(plan, out);

  const image = imagesOfStack(out).find((ref) => /^caddy[:@]/.test(ref));
  if (!image) throw new CheckError('the stack names no Caddy image');
  const mounts = ['-v', `${join(out, 'Caddyfile')}:/etc/caddy/Caddyfile:ro`, ...(profile.name === 'files' ? ['-v', `${join(out, 'certs')}:/certs:ro`] : [])];
  run('docker', ['run', '--rm', ...mounts, '-e', `PLATFORM_DOMAIN=${plan.domain}`, '-e', 'ACME_EMAIL=ops@example.com', image, 'caddy', 'validate', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile']);
  console.log(`  ✓ ${profile.name}: caddy validate (${image})`);
  if (!profile.live) return;

  try {
    run('docker', ['compose', 'up', '-d', '--no-deps', 'caddy'], { cwd: out });
    const trusted = profile.name === 'files' ? readFileSync(join(out, CERT_FILE), 'utf8') : await until('root.crt in certs/caddy-ca', () => readAsRoot(out, CADDY_ROOT_FILE));
    for (const host of hostNamesOf(plan)) {
      // No module runs behind it: any HTTP answer (502) means the handshake and the name were right.
      const answer = await until(`HTTPS to ${host}`, async () => {
        const r = await fetchOver(host, [...rootCertificates, trusted]);
        return r.ok ? r : null;
      });
      const refused = await fetchOver(host, [...rootCertificates]);
      if (refused.ok) throw new CheckError(`${host} was trusted without the stack's root — it serves a certificate it should not`);
      console.log(`  ✓ ${profile.name}: https://${host} answers ${answer.status} trusting the stack's root, refused without (${refused.error})`);
    }
  } finally {
    spawnSync('docker', ['compose', 'down', '-v'], { cwd: out, stdio: 'ignore' });
  }
}

async function main() {
  run('docker', ['compose', 'version']);
  const base = mkdtempSync(join(tmpdir(), 'caddy-check-'));
  try {
    for (const profile of PROFILES) await checkProfile(profile, base);
    console.log('\n✓ every Caddyfile profile accepted and served');
  } finally {
    // Caddy wrote its authority as root into the bind mount; root's files go with a root container.
    spawnSync('docker', ['run', '--rm', '-v', `${base}:/x`, '--entrypoint', 'rm', 'alpine:3.20', '-rf', '/x/internal/certs'], { stdio: 'ignore' });
    rmSync(base, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`\n✗ ${err.message}`);
    process.exit(1);
  });
}
