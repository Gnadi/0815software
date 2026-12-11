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

describe.each(FILES)('%s', (file) => {
  const text = readFileSync(`${ROOT}${file}`, 'utf8');
  /** The RUN instruction (with its continuation lines) that installs the package's dependencies. */
  const install = text.split(/\n(?=[A-Z]+ )/).find((i) => i.startsWith('RUN') && /npm ci/.test(i) && !/platform\/clients/.test(i));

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
    expect(text).toMatch(/^FROM node:22-alpine$/m);
  });
});
