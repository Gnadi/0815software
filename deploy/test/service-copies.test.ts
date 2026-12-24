import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Every service installs and runs alone, so what several need each has as a
 * copy. A fix to one of these guards is a fix only when all of them have it.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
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

  it.each(['server/hardening.ts', 'server/request-errors.ts', 'server/shutdown.ts'])('%s is the modules’ copy-in (scripts/new-module.mjs --sync writes theirs only)', (file) => {
    const module = readFileSync(join(ROOT, 'modules/mod-03-inventory-management', file), 'utf8');
    const copies = copiesOf(file);
    expect(copies).toHaveLength(services.length);
    for (const copy of copies) expect(copy.text === module, `${copy.path} differs from MOD-03's`).toBe(true);
  });

  it('a service that writes to people carries the same language layer as every other (docs/LANGUAGES.md)', () => {
    const module = readFileSync(join(ROOT, 'modules/mod-03-inventory-management/shared/i18n.ts'), 'utf8');
    const layers = copiesOf('shared/i18n.ts');
    expect(layers.length).toBeGreaterThanOrEqual(6);
    for (const copy of layers) expect(copy.text === module, `${copy.path} differs from MOD-03's`).toBe(true);
    for (const file of ['server/language.ts', 'shared/locales/index.ts', 'test/i18n.test.ts']) {
      const [first, ...rest] = copiesOf(file);
      expect(rest, file).toHaveLength(layers.length - 1);
      for (const copy of rest) expect(copy.text === first!.text, `${copy.path} differs from ${first!.path}`).toBe(true);
    }
  });

  it('append-only.ts is the modules’ copy-in, wherever a service has history to hold', () => {
    const module = readFileSync(join(ROOT, 'modules/mod-03-inventory-management/server/append-only.ts'), 'utf8');
    const copies = copiesOf('server/append-only.ts');
    expect(copies.length).toBeGreaterThanOrEqual(7);
    for (const copy of copies) expect(copy.text === module, `${copy.path} differs from MOD-03's`).toBe(true);
  });

  it('callers.ts — who may call a service — is the same in every service', () => {
    const [first, ...rest] = copiesOf('server/callers.ts');
    expect(rest).toHaveLength(services.length - 1);
    for (const copy of rest) expect(copy.text === first!.text, `${copy.path} differs from ${first!.path}`).toBe(true);
  });

  it('every module and service answers a refused request through request-errors.ts, and ends when told to', () => {
    const packages = [...services.map((s) => `platform/${s}`), ...readdirSync(join(ROOT, 'modules')).filter((d) => /^mod-\d\d-/.test(d)).map((m) => `modules/${m}`)];
    for (const p of packages) {
      const app = readFileSync(join(ROOT, p, 'server/app.ts'), 'utf8');
      expect(readFileSync(join(ROOT, p, 'server/index.ts'), 'utf8'), `${p}: killed at every stop, whatever is running`).toMatch(/\nstopCleanly\(server, db[,)]/);
      expect(app, `${p}: broken JSON or a body too large would be a 500`).toMatch(/requestError\(err\)[\s\S]*status\(500\)/);
    }
  });
});
