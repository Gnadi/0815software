import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * A module has two TypeScript configs, one for the screens and one for the
 * server. The documented check named only the first, so a type error in server
 * code passed it. `npm run typecheck` covers every config a package has.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const packages = ['modules', 'platform'].flatMap((dir) =>
  readdirSync(root + dir)
    .filter((name) => existsSync(`${root}${dir}/${name}/package.json`))
    .map((name) => `${dir}/${name}`),
);

describe('npm run typecheck', () => {
  it.each([...packages, 'deploy'])('covers every config of %s', (dir) => {
    const { scripts } = JSON.parse(readFileSync(`${root}${dir}/package.json`, 'utf8')) as { scripts: Record<string, string> };
    for (const config of readdirSync(root + dir).filter((f) => /^tsconfig.*\.json$/.test(f))) {
      expect(scripts.typecheck, `${dir}: ${config}`).toContain(`tsc -p ${config} --noEmit`);
    }
  });
});
