/**
 * A customer's stack starts empty. Example rows in a company's books cannot
 * simply be deleted (finalized invoices), and example accounts sign in with
 * passwords this public repository prints — so production loads them only when
 * DEMO_DATA=true asks for it by name, and the generator never does.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { modules, services } from '../../modules/registry.mjs';
import { parseArgs, planStack, renderCompose, renderEnv, renderReadme } from '../provision.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const packages: string[] = [
  ...modules.map((m: { id: string }) => `modules/${m.id}`),
  ...services.map((s: { id: string }) => `platform/${s.id}`),
];

describe.each(packages)('%s', (pkg) => {
  const index = readFileSync(`${root}/${pkg}/server/index.ts`, 'utf8');

  it('loads example data only behind demoDataFromEnv()', () => {
    // PS-10 configures numbering formats, no rows; PS-12 prints a hint.
    if (pkg.includes('ps-10-') || pkg.includes('ps-12-')) return;
    const calls = index.split('\n').filter((line) => /^\s*(if \(.*\) )?(await )?(seed|seedMeta)\(/.test(line));
    for (const line of calls) {
      const at = index.indexOf(line);
      const guarded = /if \((demoData|demoDataFromEnv\(\))\)/.test(line) || /if \(demoData\) \{\s*$/.test(index.slice(0, at));
      expect(guarded, `${pkg}/server/index.ts: "${line.trim()}" would run in production`).toBe(true);
    }
  });

  it('reads DEMO_DATA strictly', async () => {
    if (pkg.includes('ps-12-')) return;
    const { demoDataFromEnv } = await import(`${root}/${pkg}/server/guard.ts`);
    expect(demoDataFromEnv({})).toBe(true);
    expect(demoDataFromEnv({ NODE_ENV: 'production' })).toBe(false);
    expect(demoDataFromEnv({ NODE_ENV: 'production', DEMO_DATA: ' ' })).toBe(false);
    expect(demoDataFromEnv({ NODE_ENV: 'production', DEMO_DATA: 'true' })).toBe(true);
    expect(demoDataFromEnv({ DEMO_DATA: 'false' })).toBe(false);
    expect(() => demoDataFromEnv({ DEMO_DATA: 'yes' })).toThrow(/DEMO_DATA must be true or false/);
  });
});

describe('a generated stack', () => {
  const all = modules.map((m: { id: string }) => m.id).join(',');
  const plan = planStack(parseArgs(['--customer', 'blaustern', '--domain', 'erp.blaustern.example', '--modules', all, '--out', '/tmp/unused']));

  it('never asks for example data', () => {
    expect(renderCompose(plan, '../..') + renderEnv(plan)).not.toContain('DEMO_DATA');
  });

  it('gives MOD-09, which has no PS-01, its first administrator', () => {
    const mod09 = plan.modules.find((m: { mod: { id: string } }) => m.mod.id === 'mod-09-document-management')!;
    expect(mod09.env.ADMIN_PASSWORD).toBe('${MOD09_ADMIN_PASSWORD}');
    expect(renderEnv(plan)).toMatch(/^MOD09_ADMIN_PASSWORD=[0-9a-f]{32,}$/m);
    expect(renderReadme(plan)).toContain('creates the first administrator on the first start');
  });

  it('leaves the public demo as the one place that does', () => {
    const asking = readdirSync(`${root}/deploy`, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(`${root}/deploy/${d.name}/docker-compose.yml`))
      .filter((d) => readFileSync(`${root}/deploy/${d.name}/docker-compose.yml`, 'utf8').includes('DEMO_DATA'))
      .map((d) => d.name);
    expect(asking).toEqual(['demo']);
  });
});
