import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * A module has two TypeScript configs, one for the screens and one for the
 * server. The documented check named only the first, so a type error in server
 * code passed it. `npm run typecheck` covers every config a package has.
 *
 * The tests have a third (`test/tsconfig.json`): Vitest checks no types, so a
 * test that passed arguments nobody reads any more, or asserted on a field
 * that is gone, went on passing.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const packages = ['modules', 'platform'].flatMap((dir) =>
  readdirSync(root + dir)
    .filter((name) => existsSync(`${root}${dir}/${name}/package.json`))
    .map((name) => `${dir}/${name}`),
);
const typecheckOf = (dir: string) =>
  (JSON.parse(readFileSync(`${root}${dir}/package.json`, 'utf8')) as { scripts: Record<string, string> }).scripts.typecheck;

/** What tsc makes of a config: the options after `extends`, and the files it reads. */
function effective(dir: string, config: string): { compilerOptions: Record<string, unknown>; files?: string[] } {
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  const run = spawnSync(process.execPath, [tsc, '-p', config, '--showConfig'], { cwd: root + dir, encoding: 'utf8' });
  expect(run.status, run.stdout + run.stderr).toBe(0);
  return JSON.parse(run.stdout);
}

describe('npm run typecheck', () => {
  it.each([...packages, 'deploy'])('covers every config of %s', (dir) => {
    for (const config of readdirSync(root + dir).filter((f) => /^tsconfig.*\.json$/.test(f))) {
      expect(typecheckOf(dir), `${dir}: ${config}`).toContain(`tsc -p ${config} --noEmit`);
    }
  });

  it.each(packages)('covers the tests of %s, as strictly as the code they test', (dir) => {
    expect(typecheckOf(dir)).toContain('tsc -p test/tsconfig.json --noEmit');
    const { compilerOptions, files = [] } = effective(dir, 'test/tsconfig.json');
    // Paths are relative to the config, which lies in test/.
    const read = files.map((f) => f.replace(/^\.\//, ''));
    const tests = (readdirSync(`${root}${dir}/test`, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f));
    expect(tests.length).toBeGreaterThan(0);
    expect(read).toEqual(expect.arrayContaining(tests));
    expect(compilerOptions).toMatchObject({ strict: true, noUnusedLocals: true, noUnusedParameters: true, noFallthroughCasesInSwitch: true, noEmit: true });
  });

  it.each(packages)('keeps the tests of %s out of what is built', (dir) => {
    for (const config of readdirSync(root + dir).filter((f) => /^tsconfig.*\.json$/.test(f))) {
      expect((effective(dir, config).files ?? []).filter((f) => f.startsWith('./test/')), config).toEqual([]);
    }
  });

  it('is the same in a module the generator writes', () => {
    expect(typecheckOf('scripts/module-template')).toBe(typecheckOf('modules/mod-03-inventory-management'));
  });

  it('runs in CI for deploy, the clients, every service and every module', () => {
    const workflow = readFileSync(`${root}.github/workflows/test.yml`, 'utf8');
    const jobs = workflow.split(/^ {2}(?=[a-z-]+:$)/m);
    for (const job of ['deploy', 'clients', 'platform-services', 'modules']) {
      expect(jobs.find((text) => text.startsWith(`${job}:`)), job).toContain('run: npm run typecheck');
    }
  });
});
