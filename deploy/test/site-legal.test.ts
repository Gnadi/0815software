import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LEGAL } from '../../src/i18n/legal.js';

/**
 * What the website says about who runs it and what it does with a visitor's
 * data. It named a company that does not exist, two copyright holders, two
 * addresses for security reports, and one of two values it stores in the browser.
 */
const root = fileURLToPath(new URL('../..', import.meta.url));
const read = (file: string): string => readFileSync(`${root}/${file}`, 'utf8');
const site = (readdirSync(`${root}/src`, { recursive: true }) as string[])
  .filter((f) => /\.(astro|ts)$/.test(f))
  .map((f) => ({ file: `src/${f}`, text: read(`src/${f}`) }));

describe('the operator of the website', () => {
  it('is said in one place, and is not an invented company', () => {
    for (const { file, text } of site) {
      expect(text, file).not.toMatch(/0815software GmbH|ATU ?0815|\bTMG\b/i);
    }
    for (const page of ['src/pages/imprint.astro', 'src/pages/privacy.astro', 'src/components/SiteFooter.astro']) {
      expect(read(page), page).toContain("from '../data/operator'");
    }
  });

  it('licence and security policy are the files of the repository, not a second version', () => {
    expect(read('src/pages/license.astro')).toContain("'../../LICENSE?raw'");
    // The AGPL's text names only its own author; whose software this is stands in the README.
    expect(read('src/data/operator.ts')).toContain("'../../README.md?raw'");
    expect(read('README.md')).toMatch(/^Copyright \(C\) \d{4} \S/m);
    expect(read('src/pages/security.astro')).toContain("'../../SECURITY.md'");
    for (const { file, text } of site) expect(text, file).not.toMatch(/Copyright \(c\) \d{4}/i);
  });
});

describe('the legal texts', () => {
  it('stand in German as in English, and every key a page asks for exists', () => {
    expect(Object.keys(LEGAL.de).sort()).toEqual(Object.keys(LEGAL.en).sort());
    for (const lang of ['en', 'de'] as const) for (const [key, text] of Object.entries(LEGAL[lang])) expect(text.trim(), `${lang} ${key}`).not.toBe('');
    for (const page of ['src/pages/imprint.astro', 'src/pages/privacy.astro', 'src/components/Contact.astro']) {
      for (const m of read(page).matchAll(/['"]((?:legal|imprint|privacy|contact\.privacy)[a-z.]*)['"]/g)) {
        if (m[1]!.includes('.')) expect(LEGAL.en, `${page}: ${m[1]}`).toHaveProperty([m[1]!]);
      }
    }
  });

  it('name every value the site stores in the browser', () => {
    const keys = new Set(site.flatMap(({ text }) => [...text.matchAll(/(?:local|session)Storage\.setItem\('([^']+)'/g)].map((m) => m[1]!)));
    expect([...keys].sort()).toEqual(['lang', 'showcase-notice']);
    for (const key of keys) {
      expect(LEGAL.en['privacy.storage.p1']).toContain(`“${key}”`);
      expect(LEGAL.de['privacy.storage.p1']).toContain(`„${key}“`);
    }
    // A cookie would need more than a sentence.
    for (const { file, text } of site) expect(text, file).not.toMatch(/document\.cookie/);
  });
});
