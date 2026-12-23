import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');

/**
 * `\S+@\S+\.\S+` lets every part swallow the separators, so a refusal tries
 * every way to split the text: 1 MB of `@` or `.` holds the one thread a
 * module has for days, on a form anyone can send. The pattern used everywhere
 * excludes `@` from each part and the dot from the domain's first label, which
 * leaves exactly one way to split.
 */
describe('e-mail patterns', () => {
  it('no package checks an address with a pattern that backtracks', () => {
    const files = execFileSync('git', ['ls-files', '*.ts', '*.tsx', '*.mjs', '*.astro'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
    const bad = files
      .filter((f) => f !== 'deploy/test/email-patterns.test.ts' && existsSync(join(ROOT, f)))
      .filter((f) => {
        const source = readFileSync(join(ROOT, f), 'utf8');
        return ['\\S+@\\S+', '@[^\\s@]+\\.[^\\s@]+$', '@[^@\\s]+\\.[^@\\s]+$'].some((p) => source.includes(p));
      });
    expect(bad).toEqual([]);
  });

  it('the pattern in use answers at once', () => {
    const pattern = /^[^\s@]+@[^\s@.]+\.[^\s@]+$/;
    const started = performance.now();
    for (const hostile of ['@'.repeat(1e6), `a@${'.'.repeat(1e6)}@`, `a@${'b.'.repeat(5e5)}@`, 'a'.repeat(1e6)]) expect(pattern.test(hostile)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
    for (const ok of ['a@b.at', 'first.last+tag@mail.example.co.at']) expect(pattern.test(ok)).toBe(true);
  });
});
