import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The guard against spreadsheet formulas in an export is a copy in every
 * module that writes CSV. MOD-03's suite pins what it does; this holds the
 * others to it, so a hole found once is closed everywhere.
 */
const MODULES = join(import.meta.dirname, '..', '..', 'modules');
const guard = (slug: string): string => {
  const source = readFileSync(join(MODULES, slug, 'server', 'csv.ts'), 'utf8');
  return /const FORMULA_LEAD[\s\S]*?\nfunction neutralizeFormula[\s\S]*?\n}\n/.exec(source)?.[0] ?? '';
};
const slugs = readdirSync(MODULES).filter((d) => existsSync(join(MODULES, d, 'server', 'csv.ts')));

describe('CSV exports start no formula', () => {
  it.each(slugs)('%s carries the guard of MOD-03', (slug) => {
    expect(guard(slug)).not.toBe('');
    expect(guard(slug)).toBe(guard('mod-03-inventory-management'));
  });
});
