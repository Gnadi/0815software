/**
 * A module as its people use it: built, started on a scratch database with its
 * demo data, and signed into with a real browser. Shared by mobile-check.mjs
 * (does it fit a phone) and ui-flows.mjs (does the button do what it says).
 *
 * Needs Playwright with Chromium — preinstalled in dev containers; the
 * workflows that run these install it.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = await import('playwright');
}

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Where a module keeps its staff sign-in, when it is not the front page. */
export const LOGIN_PATH = { 'mod-07-storefront': '/admin', 'mod-01-customer-portal': '/', 'mod-12-support-tickets': '/agent' };

const freePort = () =>
  new Promise((ok) => {
    const s = createServer();
    s.listen(0, () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });

export async function startModule(id, { skipBuild = false, env: extra = {} } = {}) {
  const dir = join(ROOT, 'modules', id);
  if (!skipBuild) execFileSync('npm', ['run', '--silent', 'build'], { cwd: dir, stdio: 'inherit' });
  const scratch = mkdtempSync(join(tmpdir(), `${id}-`));
  const port = await freePort();
  const env = {
    ...process.env,
    PORT: String(port),
    DATABASE_PATH: join(scratch, 'data.db'),
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'mobile-check',
    SESSION_SECRET: 'mobile-check-secret',
    STORAGE_DIR: join(scratch, 'storage'),
    EXPORTS_DIR: join(scratch, 'exports'),
    DOCUMENTS_DIR: join(scratch, 'documents'),
    NODE_ENV: 'development',
    ...extra,
  };
  const child = spawn('node', ['dist/server/server/index.js'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return { base, stop: () => (child.kill(), rmSync(scratch, { recursive: true, force: true })), log: () => log };
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  child.kill();
  throw new Error(`${id} did not start:\n${log}`);
}

/** Demo accounts of the modules that keep their own users; everywhere else the local administrator signs in. */
const ACCOUNTS = {
  'mod-01-customer-portal': ['anna.berger@example.de', 'demo-anna'],
  'mod-09-document-management': ['admin', 'demo-admin'],
};

export async function signIn(page, base, id) {
  await page.goto(`${base}${LOGIN_PATH[id] ?? '/'}`, { waitUntil: 'networkidle' });
  const password = page.locator('input[type="password"]').first();
  const [name, secret] = ACCOUNTS[id] ?? ['admin', 'mobile-check'];
  await page.locator('input[autocomplete="username"], input[type="email"], input[name="username"]').first().fill(name);
  await password.fill(secret);
  await page.locator('button[type="submit"]').first().click();
  // Say so: two modules were "without a finding" for months because only their
  // sign-in page had ever been looked at.
  await password.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {
    throw new Error(`nobody could sign in as ${name}`);
  });
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(300);
}
