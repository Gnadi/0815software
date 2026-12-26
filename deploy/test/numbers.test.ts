import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { centsToInput, decimalText, parseDecimal, parseEurToCents, readBack } from '../../modules/mod-04-invoice-billing/src/numbers.js';

const MODULES = join(import.meta.dirname, '..', '..', 'modules');
const modules = readdirSync(MODULES).filter((d) => d.startsWith('mod-'));

/** How a typed number is read — the same in every module, so tested once. */
describe('numbers as people here type them', () => {
  it.each<[string, number | null]>([
    ['1.000', 1000],
    ['1.250,00', 1250],
    ['1.234.567,5', 1234567.5],
    ['12,5', 12.5],
    ['12.5', 12.5],
    ['0.125', 0.125],
    ['0,125', 0.125],
    ['1234.567', 1234.567],
    ['1,234.50', 1234.5],
    ['1 250,5', 1250.5],
    ["1'250.50", 1250.5],
    ['-2,5', -2.5],
    ['−3', -3],
    ['8,0', 8],
    [',5', 0.5],
    ['5,', 5],
    ['', null],
    [',', null],
    ['1.00.000', null],
    ['1,2,3', null],
    ['12a', null],
    ['1e3', null],
    ['NaN', null],
  ])('%j → %j', (text, value) => {
    expect(parseDecimal(text)).toBe(value);
  });

  it.each<[string, number | null]>([
    ['1.250,00 €', 125000],
    ['1.000', 100000],
    ['12,50', 1250],
    ['12.50', 1250],
    ['0,07', 7],
    ['1.234.567,89', 123456789],
    ['12,505', null],
    ['-1', null],
    ['', null],
  ])('as an amount %j → %j cents', (text, cents) => {
    expect(parseEurToCents(text)).toBe(cents);
  });

  it('what a form is prefilled with is read back as the same number', () => {
    for (const n of [1.125, 1000, 0.5, 12.3456, 1234.567, -2.25]) expect(parseDecimal(decimalText(n))).toBe(n);
    for (const cents of [0, 7, 1250, 100000, 123456789]) expect(parseEurToCents(centsToInput(cents))).toBe(cents);
  });

  it('shows what it understood unmistakably', () => {
    expect(readBack(1000)).toBe('1\u00a0000');
    expect(readBack(1234567.5, 2)).toBe('1\u00a0234\u00a0567,50');
    expect(readBack(-0.125)).toBe('−0,125');
  });
});

describe('the copies', () => {
  const original = (file: string) => readFileSync(join(MODULES, 'mod-04-invoice-billing/src', file), 'utf8');

  it.each(['numbers.ts', 'components/DecimalInput.tsx'])('every src/%s is the same file', (file) => {
    const differing = modules.filter((m) => existsSync(join(MODULES, m, 'src', file)) && readFileSync(join(MODULES, m, 'src', file), 'utf8') !== original(file));
    expect(differing).toEqual([]);
  });

  it('no screen turns a comma into a point by itself', () => {
    const bad = modules.flatMap((m) =>
      readdirSync(join(MODULES, m, 'src'), { recursive: true, encoding: 'utf8' })
        .filter((f) => /\.tsx?$/.test(f) && f !== 'numbers.ts')
        .filter((f) => /replace\((','|\/,\/g?), ?'\.'\)|step="any"/.test(readFileSync(join(MODULES, m, 'src', f), 'utf8')))
        .map((f) => `${m}/src/${f}`),
    );
    // Hours have a grammar of their own ("38:30"); the duration tests pin it.
    expect(bad).toEqual(['mod-11-time-tracking/src/format.ts']);
  });
});
