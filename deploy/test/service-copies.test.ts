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

  it('server/hardening.ts is the modules’ copy-in (scripts/new-module.mjs --sync writes theirs only)', () => {
    const module = readFileSync(join(ROOT, 'modules/mod-03-inventory-management/server/hardening.ts'), 'utf8');
    const copies = copiesOf('server/hardening.ts');
    expect(copies).toHaveLength(services.length);
    for (const copy of copies) expect(copy.text === module, `${copy.path} differs from MOD-03's`).toBe(true);
  });
});
