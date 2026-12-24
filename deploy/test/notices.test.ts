/**
 * What an image carries from others is named in it (docs/LICENSING.md). CI
 * has no Docker, so the script runs against a small root of its own; the apk
 * records are copied from Alpine 3.22's database.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { collect, needsSource, renderNotices } from '../lib/notices.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const APK = `C:Q1abc=
P:busybox
V:1.37.0-r18
U:https://busybox.net/
L:GPL-2.0-only
o:busybox
c:28ab379633dca30ff5d3ebd36b274d15a2f15719
F:bin
R:busybox

C:Q1def=
P:musl
V:1.2.5-r10
U:https://musl.libc.org/
L:MIT
o:musl
c:1a5f5e699b2eae883e73c93a789f87bd89a2a190
`;

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
function image(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'notices-'));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const pkg = (name: string, extra = {}) => JSON.stringify({ name, version: '1.0.0', license: 'MIT', ...extra });

describe('the notices of an image', () => {
  it('names every package, with its text, and the source of the GPL ones', () => {
    const root = image({
      'lib/apk/db/installed': APK,
      'etc/alpine-release': '3.22.1\n',
      'app/node_modules/express/package.json': pkg('express'),
      'app/node_modules/express/LICENSE': 'Copyright (c) 2009 TJ',
      'app/node_modules/express/node_modules/inner/package.json': pkg('inner', { license: 'ISC' }),
      'app/node_modules/express/node_modules/inner/LICENSE.md': 'Copyright (c) Inner',
      'app/node_modules/@scope/part/package.json': pkg('@scope/part', { author: 'A. Author' }),
      'app/node_modules/@0815software/platform-clients/package.json': pkg('@0815software/platform-clients'),
      'app/dist/client/THIRD-PARTY-LICENSES.md': '# Licenses\nreact Copyright (c) Meta',
      'app/assets/fonts/OFL.txt': 'SIL OPEN FONT LICENSE',
    });
    const text = renderNotices(collect(join(root, 'app'), root));
    expect(text).toContain('busybox 1.37.0-r18 — GPL-2.0-only — aports busybox @ 28ab379633dca30ff5d3ebd36b274d15a2f15719');
    expect(text).toContain('musl 1.2.5-r10 — MIT');
    expect(text).not.toContain('MIT — aports musl');
    for (const notice of ['Copyright (c) 2009 TJ', 'Copyright (c) Inner', 'react Copyright (c) Meta', 'SIL OPEN FONT LICENSE']) expect(text).toContain(notice);
    expect(text).toContain('ships no licence text; author: A. Author');
    expect(text).not.toContain('--- @0815software/');
  });

  it('refuses to write an empty list where there is no package database', () => {
    expect(() => collect('/app', image({}))).toThrow(/runs inside the image/);
  });

  it('knows which licences come with a right to the source', () => {
    for (const l of ['GPL-2.0-only', 'LGPL-2.1-or-later', 'MPL-2.0 AND MIT', 'MIT AND GPL-2.0-or-later', 'GPL-3.0-or-later WITH Font-exception-2.0']) expect(needsSource(l), l).toBe(true);
    for (const l of ['MIT', 'Apache-2.0', 'Zlib', 'ISC']) expect(needsSource(l), l).toBe(false);
  });
});

describe('every release image', () => {
  it.each(['deploy/Dockerfile', 'deploy/module.Dockerfile', 'deploy/setup.Dockerfile'])('%s writes them, after the last package went in or out', (file) => {
    const text = readFileSync(join(ROOT, file), 'utf8');
    const at = text.indexOf('RUN node /tmp/notices.mjs /app /THIRD-PARTY-NOTICES.txt');
    expect(at).toBeGreaterThan(0);
    expect(text.slice(at)).not.toMatch(/^RUN.*(apk (add|del)|npm )/m);
  });

  it('gets no test directory: it holds documents of other publishers', () => {
    const ignore = readFileSync(join(ROOT, '.dockerignore'), 'utf8').split('\n');
    expect(ignore).toContain('platform/*/test');
    expect(ignore).toContain('modules/*/test');
  });

  it("keeps the notices of the browser's bundle, in every module", () => {
    const modules = readdirSync(join(ROOT, 'modules')).filter((d) => d.startsWith('mod-'));
    for (const file of [...modules.map((m) => `modules/${m}/vite.config.ts`), 'scripts/module-template/vite.config.ts']) {
      expect(readFileSync(join(ROOT, file), 'utf8'), file).toContain("license: { fileName: 'THIRD-PARTY-LICENSES.md' }");
    }
  });
});

it('names every schema directory in docs/LICENSING.md', () => {
  const doc = readFileSync(join(ROOT, 'docs/LICENSING.md'), 'utf8');
  for (const pkgDir of ['platform/ps-12-banking', 'modules/mod-04-invoice-billing', 'modules/mod-08-reporting-suite']) {
    for (const e of readdirSync(join(ROOT, pkgDir, 'test/schema'), { withFileTypes: true })) {
      if (e.isDirectory()) expect(doc, `${pkgDir}/${e.name}`).toContain(`\`${e.name}/\``);
    }
  }
});
