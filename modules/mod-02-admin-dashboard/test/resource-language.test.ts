import { afterEach, describe, expect, it, vi } from 'vitest';
import { resources, type FieldDef } from '../shared/resources.js';
import { validateRecord } from '../server/validate.js';

/**
 * The tables come from `shared/resources.ts`, so their names are data here:
 * shown in the reader's language, filtered by and saved as configured.
 */
async function screens(lang: string) {
  vi.resetModules();
  vi.stubGlobal('window', { location: { href: 'https://admin.example/' }, localStorage: { getItem: () => lang, setItem: () => undefined } });
  vi.stubGlobal('document', { documentElement: {} });
  await (await import('../src/i18n')).startLanguage();
  return import('../src/resource-texts');
}

afterEach(() => vi.unstubAllGlobals());

const german = async () => {
  const [common, own] = [(await import('../shared/locales/de.common.js')).default, (await import('../shared/locales/de.js')).default];
  return new Set([...Object.keys(common.messages), ...Object.keys(common.server), ...Object.keys(own.messages), ...Object.keys(own.server)]);
};

describe('the configured tables in the reader’s language', () => {
  it('have a German name for every label, description, hint and option', async () => {
    const known = await german();
    const texts = resources.flatMap((r) => [
      r.label,
      r.description,
      ...r.fields.flatMap((f: FieldDef) => [f.label, f.patternHint, ...(f.options ?? []).filter((o) => !/^[A-Z]{2}$/.test(o))]),
    ]);
    expect(texts.filter((text) => text !== undefined && !known.has(text))).toEqual([]);
  });

  it('are shown translated and stay in the model as they are saved', async () => {
    const { labelOf, labelInText, optionText } = await screens('de');
    const customers = resources.find((r) => r.name === 'customers')!;
    const status = customers.fields.find((f) => f.name === 'status')!;
    expect([labelOf(customers), labelInText(customers), status.options!.map(optionText)]).toEqual(['Kunden', 'Kunden', ['Interessent', 'aktiv', 'inaktiv']]);
    expect(status.options).toEqual(['prospect', 'active', 'inactive']);
    expect((await screens('en')).labelInText(customers)).toBe('customers');
  });

  it('show a table somebody added without a translation as they wrote it', async () => {
    const { labelOf, optionText } = await screens('de');
    expect([labelOf({ label: 'Vessels' }), optionText('moored')]).toEqual(['Vessels', 'moored']);
  });

  it('name the field and what is wrong with it, both in German', async () => {
    const { refusalText } = await screens('de');
    const products = resources.find((r) => r.name === 'products')!;
    const { errors } = validateRecord(products, { sku: 'a b', price: -1, stock: 'x', category: 'boats' });
    expect(errors.map((e) => refusalText(products, e))).toEqual([
      'Art.-Nr. darf nur Großbuchstaben, Ziffern und Bindestriche enthalten',
      'Name ist erforderlich',
      expect.stringMatching(/^Kategorie /),
      'Preis (EUR) muss mindestens 0 sein',
      'Bestand muss eine Zahl sein',
    ]);
  });
});
