import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every service installs and runs alone, so what several need each has as a
 * copy. A fix to one of these guards is a fix only when all of them have it.
 */
const ROOT = new URL('../../', import.meta.url).pathname;
const services = readdirSync(join(ROOT, 'platform')).filter((d) => /^ps-\d\d-/.test(d));
const copiesOf = (file: string) =>
  services
    .map((s) => join(ROOT, 'platform', s, file))
    .filter((p) => existsSync(p))
    .map((p) => ({ path: p.slice(ROOT.length), text: readFileSync(p, 'utf8') }));

describe('files the services carry as copies', () => {
  it.each(['server/egress.ts', 'test/seam-timeout.test.ts'])('%s is the same everywhere', (file) => {
    const [first, ...rest] = copiesOf(file);
    expect(rest.length).toBeGreaterThan(2);
    for (const copy of rest) expect(copy.text === first!.text, `${copy.path} differs from ${first!.path}`).toBe(true);
  });

  it('long-fetch.ts and retry-fetch.ts are the same everywhere, in the clients too', () => {
    for (const [file, atLeast] of [['server/long-fetch.ts', 3], ['server/retry-fetch.ts', 4], ['test/retry-fetch.test.ts', 4]] as const) {
      const [first, ...rest] = copiesOf(file);
      expect(rest.length).toBeGreaterThanOrEqual(atLeast - 1);
      for (const copy of rest) expect(copy.text === first!.text, `${copy.path} differs from ${first!.path}`).toBe(true);
    }
    expect(readFileSync(join(ROOT, 'platform/clients/src/long-fetch.ts'), 'utf8')).toBe(copiesOf('server/long-fetch.ts')[0]!.text);
  });

  it('server/hardening.ts is the modules’ copy-in (scripts/new-module.mjs --sync writes theirs only)', () => {
    const module = readFileSync(join(ROOT, 'modules/mod-03-inventory-management/server/hardening.ts'), 'utf8');
    const copies = copiesOf('server/hardening.ts');
    expect(copies).toHaveLength(services.length);
    for (const copy of copies) expect(copy.text === module, `${copy.path} differs from MOD-03's`).toBe(true);
  });
});
