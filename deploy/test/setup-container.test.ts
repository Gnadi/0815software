/**
 * The setup assistant in its own image (deploy/setup.Dockerfile): only the
 * mounted folder, no Docker, no repository to build from — and an image that
 * actually contains every file the assistant imports. Driven through the
 * same SETUP_* variables the Dockerfile sets.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkHealth, commandsFor, createSetupServer, environment, generate, previewOf } from '../setup.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FORM = { customer: 'b', domain: 'b.example.com', modules: ['mod-04-invoice-billing'] };
let stacks = '';
const saved = { ...process.env };

beforeEach(() => {
  stacks = mkdtempSync(join(tmpdir(), 'setup-container-'));
  Object.assign(process.env, { SETUP_IN_CONTAINER: '1', SETUP_STACKS_DIR: stacks, SETUP_IMAGE_VERSION: '1.2.0', SETUP_HOST_DIR: 'C:\\stacks' });
});
afterEach(() => {
  for (const key of ['SETUP_IN_CONTAINER', 'SETUP_STACKS_DIR', 'SETUP_IMAGE_VERSION', 'SETUP_HOST_DIR']) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(stacks, { recursive: true, force: true });
});

describe('in the container', () => {
  it('writes stacks into the mounted folder, on release images only', () => {
    expect(previewOf(FORM).errors).toEqual([expect.objectContaining({ field: 'imageVersion' })]);
    const preview = previewOf({ ...FORM, imageVersion: '1.2.0' });
    expect(preview.ok).toBe(true);
    expect(preview.plan!.out).toBe(join(stacks, 'b'));
    const result = generate({ ...FORM, imageVersion: '1.2.0' });
    expect(readFileSync(join(result.dir, 'docker-compose.yml'), 'utf8')).not.toContain('build:');
  });

  it('refuses a folder outside the mount, which would vanish with the container', () => {
    const errors = previewOf({ ...FORM, imageVersion: '1.2.0', out: '/etc/stack' }).errors;
    expect(errors).toEqual([expect.objectContaining({ field: 'out' })]);
    expect(previewOf({ ...FORM, imageVersion: '1.2.0', out: `${stacks}-sibling/b` }).ok).toBe(false);
  });

  it('starts no command: it holds no Docker, npm or sources', () => {
    const { dir } = generate({ ...FORM, imageVersion: '1.2.0' });
    for (const kind of ['install', 'smoke', 'backup-check', 'compose-up', 'compose-ps']) {
      expect(() => commandsFor(kind, dir)).toThrow(/not run from the setup container/);
    }
  });

  it('tells the page where it runs and what the mount is on the host', () => {
    expect(environment()).toMatchObject({ container: true, docker: null, imageVersion: '1.2.0', hostDir: 'C:\\stacks', defaultsDir: resolve(stacks) });
  });
});

describe('status over /api/health', () => {
  it('reports what answers and what does not', async () => {
    const up = createServer((req, res) => res.writeHead(req.url === '/api/health' ? 200 : 404).end('{}'));
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
    const port = (up.address() as AddressInfo).port;
    try {
      const results = await checkHealth([
        { n: 'MOD-04', url: `http://127.0.0.1:${port}` },
        { n: 'MOD-13', url: 'http://127.0.0.1:1' },
      ]);
      expect(results[0]).toMatchObject({ n: 'MOD-04', ok: true, status: 200 });
      expect(results[1]).toMatchObject({ n: 'MOD-13', ok: false, status: null });
    } finally {
      up.close();
    }
  });
});

describe('the Host check behind a published port', () => {
  it('takes any loopback port, and nothing that is not loopback', async () => {
    const { server, token } = createSetupServer({ copy: { en: {}, de: {} } });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const get = (host: string) =>
      new Promise<number>((r, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/api/catalogue', headers: { Host: host, 'X-Setup-Token': token } }, (res) => {
          res.resume();
          r(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
    try {
      expect(await get('127.0.0.1:9999')).toBe(200);
      expect(await get('localhost:8815')).toBe(200);
      expect(await get('192.168.1.20:8815')).toBe(421);
      expect(await get('127.0.0.1.evil.example:8815')).toBe(421);
    } finally {
      server.close();
    }
  });
});

describe('the image', () => {
  /** Every repository file setup.mjs loads, following relative imports. */
  function importsOf(file: string, seen = new Set<string>()): Set<string> {
    if (seen.has(file)) return seen;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/^import[^'"]*['"](\.{1,2}\/[^'"]+)['"]/gm)) importsOf(resolve(dirname(file), m[1]), seen);
    return seen;
  }

  it('copies every file the assistant imports, reads or serves', () => {
    const dockerfile = readFileSync(join(ROOT, 'deploy/setup.Dockerfile'), 'utf8');
    const copied = [...dockerfile.matchAll(/^COPY (.+) \S+$/gm)].flatMap((m) => m[1].split(/\s+/));
    const covered = (path: string) => copied.some((c) => path === c || path.startsWith(`${c.replace(/\/$/, '')}/`));
    const needed = [
      // image.mjs picks setup.mjs, backup.mjs or export-subject.mjs by name, so all three count.
      ...[...importsOf(join(ROOT, 'deploy/image.mjs')), ...importsOf(join(ROOT, 'deploy/setup.mjs')), ...importsOf(join(ROOT, 'deploy/backup.mjs')), ...importsOf(join(ROOT, 'deploy/export-subject.mjs'))].map((f) => relative(ROOT, f)),
      'modules/registry.json',
      'src/i18n/translations.ts',
      'deploy/setup/index.html',
      'deploy/setup/app.js',
      'deploy/setup/style.css',
    ];
    expect(needed.filter((f) => !covered(f))).toEqual([]);
  });

  it('runs as the node user, with the version it was released as, and carries what the backup job calls', () => {
    const dockerfile = readFileSync(join(ROOT, 'deploy/setup.Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/^USER node$/m);
    expect(dockerfile).toMatch(/^ENTRYPOINT \["node", "deploy\/image\.mjs"\]$/m);
    // backup.mjs shells out to these (and busybox tar): docker compose exec/cp/run, sftp.
    expect(dockerfile).toMatch(/apk add --no-cache docker-cli docker-cli-compose openssh-client/);
    expect(dockerfile).toContain('SETUP_IMAGE_VERSION=${VERSION}');
    expect(dockerfile).not.toMatch(/docker\.sock/);
  });
});
