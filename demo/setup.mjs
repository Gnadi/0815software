#!/usr/bin/env node
/**
 * One-time preparation for `npm run demo` on a fresh clone.
 *
 * Every package in this repository installs on its own (no root workspace),
 * and the modules hold a copy of the built `platform/clients` package. So
 * before the demo can boot, the clients package has to be built and each
 * service and module the demo uses needs its own `node_modules`. Without that,
 * serve.mjs has no vite or tsc to build the apps with, and the page that tells
 * visitors to "clone and run" would describe a command that cannot work.
 *
 * The package list is derived from the same selection serve.mjs boots
 * (selection.mjs + the registry), so it installs exactly what the demo needs.
 * Packages that already have node_modules are skipped; pass --force to
 * reinstall them all (e.g. after pulling changes to a lockfile).
 *
 *   npm run setup            (from demo/)
 *   npm run setup -- --force
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSelection } from '../modules/registry.mjs';
import { SELECTION } from './selection.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const force = process.argv.includes('--force');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  console.error(`The demo needs Node.js 22 or newer; this is ${process.version}.`);
  process.exit(1);
}

function run(args, cwd) {
  execFileSync(npm, args, { cwd, stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' });
}

function install(dir, label) {
  if (!force && existsSync(join(dir, 'node_modules'))) {
    console.log(`  ✓ ${label} (already installed)`);
    return;
  }
  console.log(`  ▸ ${label} …`);
  run(['ci', '--no-audit', '--no-fund'], dir);
}

const stack = resolveSelection(SELECTION);
const total = stack.services.length + stack.modules.length + 1;
console.log(`Preparing the demo: ${total} packages.\n`);

// The modules copy the clients package at install time (file: link, dist
// included), so it must be built before any module is installed.
const clients = join(ROOT, 'platform', 'clients');
install(clients, 'platform/clients');
if (force || !existsSync(join(clients, 'dist'))) run(['run', 'build'], clients);

for (const service of stack.services) install(join(ROOT, 'platform', service.id), `platform/${service.id}`);
for (const mod of stack.modules) install(join(ROOT, 'modules', mod.id), `modules/${mod.id}`);

console.log('\nDone. Start the demo with:  npm run demo');
