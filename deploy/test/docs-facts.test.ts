/**
 * What the documentation and the website say about the catalogue as a whole.
 * Counts were wrong on nine pages ("fifteen modules", "Sixteen", "Zwölf
 * Dienste") because nobody counts again when a module arrives; so the pages
 * people start from name none. Reports with a date may: they say what was.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { modules, services } from '../../modules/registry.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel: string) => readFileSync(`${ROOT}${rel}`, 'utf8');
const tracked = (...globs: string[]) => spawnSync('git', ['ls-files', '--', ...globs], { cwd: ROOT, encoding: 'utf8' }).stdout.split('\n').filter(Boolean);

const ENTRY = ['README.md', 'modules/README.md', 'platform/README.md', 'demo/README.md', 'docs/PROVISIONING.md', 'docs/DEPLOYMENT-MODEL.md', 'docs/SHELL-CONTRACT.md', 'src/pages/modules.astro', 'src/pages/platform.astro', 'src/i18n/translations.ts'];
const NUMBER = '(?:eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|elf|zwölf|dreizehn|vierzehn|fünfzehn|sechzehn|siebzehn|achtzehn|neunzehn|1[0-9])';

it('the pages people start from give no count that goes stale', () => {
  const counted = new RegExp(`(?<![-\\w])${NUMBER} (?:[\\w-]+ ){0,2}(?:modules|services|module|dienste|\\w+module|\\w+-dienste)\\b`, 'gi');
  expect(ENTRY.flatMap((rel) => [...read(rel).replace(/\s+/g, ' ').matchAll(counted)].map((m) => `${rel}: ${m[0]}`))).toEqual([]);
});

it('the README names every service and the catalogue every module', () => {
  for (const s of services as { n: string }[]) expect(read('README.md')).toContain(s.n);
  for (const m of modules as { n: string }[]) expect(read('modules/README.md')).toContain(m.n);
});

it('one Node version: what the dependencies need', () => {
  const lock = JSON.parse(read('modules/mod-03-inventory-management/package-lock.json')) as { packages: Record<string, { engines?: { node?: string } }> };
  // The highest floor among them; whoever raises it changes the texts too.
  expect(lock.packages['node_modules/better-sqlite3']!.engines!.node).toBe('>=22');
  for (const rel of tracked('*.md', '*.astro')) {
    const said = [...read(rel).matchAll(/\b(?:Requires|Docker,|need(?:s| is)?(?: <strong>)?|with) ?Node(?:\.js)? (\d+(?:\.\d+)?)/g)].map((m) => m[1]);
    expect(said.filter((v) => v !== '22.13' && v !== '26'), rel).toEqual([]);
  }
});

it('scripts find their files in a folder with a space or an umlaut', () => {
  // URL.pathname is percent-encoded: "Eigene Dateien" became "Eigene%20Dateien", which does not exist.
  const encoded = tracked('*.mjs', 'deploy/*.ts').filter((rel) => /import\.meta\.url\)\.pathname/.test(read(rel)) && !rel.endsWith('docs-facts.test.ts'));
  expect(encoded).toEqual([]);
});
