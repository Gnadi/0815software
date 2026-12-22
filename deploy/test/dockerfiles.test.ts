/**
 * Every image installs better-sqlite3 on Alpine. Its prebuilt linuxmusl binary
 * is in the package, but npm still runs binding.gyp through node-gyp, which
 * fails without Python and make — the first release build stopped exactly
 * there. CI here has no Docker to find that out, so the Dockerfiles are read.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FILES = ['deploy/Dockerfile', 'deploy/module.Dockerfile', 'deploy/demo/module.Dockerfile'];

describe.each(['deploy/Dockerfile', 'deploy/module.Dockerfile', 'deploy/setup.Dockerfile'])('%s carries no npm at run time', (file) => {
  const text = readFileSync(`${ROOT}${file}`, 'utf8');
  // npm's own dependencies are what an image scan flags in every image; the
  // images start and back up with node alone (deploy/test/backup.test.ts).
  it('removes npm, corepack and yarn after the build, and starts with node', () => {
    const strip = text.split(/\n(?=[A-Z]+ )/).find((i) => i.startsWith('RUN rm -rf /usr/local/lib/node_modules/npm'));
    expect(strip, 'no RUN removing npm').toBeDefined();
    for (const path of ['/usr/local/bin/npm', '/usr/local/bin/npx', '/usr/local/lib/node_modules/corepack', '/opt/yarn-*']) expect(strip).toContain(path);
    // Nothing after the removal may need npm.
    expect(text.slice(text.indexOf(strip!) + strip!.length)).not.toMatch(/^(RUN|CMD|ENTRYPOINT).*\bnpm\b/m);
  });
});

describe.each(FILES)('%s', (file) => {
  const text = readFileSync(`${ROOT}${file}`, 'utf8');
  /** The RUN instruction (with its continuation lines) that installs the package's dependencies. */
  const install = text.split(/\n(?=[A-Z]+ )/).find((i) => i.startsWith('RUN') && /npm ci/.test(i) && !/cd \/platform\/clients/.test(i));

  it('gives node-gyp Python and make while npm ci runs, and drops them in the same layer', () => {
    expect(install, 'no RUN with npm ci').toBeDefined();
    const add = install!.indexOf('apk add --no-cache --virtual .gyp python3 make');
    const ci = install!.indexOf('npm ci');
    const del = install!.indexOf('apk del .gyp');
    expect(add).toBeGreaterThanOrEqual(0);
    expect(add).toBeLessThan(ci);
    expect(del).toBeGreaterThan(ci);
  });

  it('builds on Alpine, where that prebuild is linuxmusl', () => {
    expect(text).toMatch(/^FROM node:26-alpine$/m);
  });
});

// Every image starts from a base that lags Alpine's own fixes; one that skips
// the upgrade ships CVEs already patched, and the image scan refuses it.
it.each([...FILES, 'deploy/setup.Dockerfile', 'deploy/demo/hub/Dockerfile'])('%s takes the Alpine fixes the base image lacks', (file) => {
  expect(readFileSync(`${ROOT}${file}`, 'utf8')).toMatch(/^FROM node:26-alpine\n(?:\s*(?:#.*)?\n)*RUN apk upgrade --no-cache$/m);
});
