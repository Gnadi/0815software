import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * "Every write names the person" holds only where the log is mounted, and above
 * the routes it is to see: one defined before it is not recorded.
 */
const MODULES = fileURLToPath(new URL('../../modules/', import.meta.url));

/** Modules without one, and why. */
const WITHOUT: Record<string, string> = {
  'mod-01': 'its users are customers; what staff do there is in its own tables',
  'mod-15': "a person's own boards; administration happens in PS-01, which records it",
  'mod-16': "a person's own boards; administration happens in PS-01, which records it",
};
/** Where a request has a person: above it stand the routes for the public and for machines. */
const GATE = /app\.use\('\/api(?:\/admin)?', (?:requireAuth\(|\(req, res, next\) => \{)/g;

describe('who changed what', () => {
  for (const dir of readdirSync(MODULES).filter((d) => /^mod-\d\d-/.test(d))) {
    const file = join(MODULES, dir, 'server/app.ts');
    if (!existsSync(file)) continue;
    const source = readFileSync(file, 'utf8');
    const mounted = source.indexOf('mountChangeLog(app');
    if (dir.slice(0, 6) in WITHOUT) {
      it(`${dir} has no change log: ${WITHOUT[dir.slice(0, 6)]}`, () => expect(mounted).toBe(-1));
      continue;
    }
    it(`${dir} records every write made with a session`, () => {
      expect(mounted).toBeGreaterThan(-1);
      const gate = [...source.matchAll(GATE)].at(-1)?.index ?? -1;
      expect(gate, 'no session gate found').toBeGreaterThan(-1);
      expect(mounted).toBeGreaterThan(gate);
      expect(source.slice(gate, mounted).match(/app\.(?:post|put|patch|delete)\(/g), 'writes nobody records').toBeNull();
    });
  }
});
