import { afterEach, describe, expect, it } from 'vitest';
import { renderLetterPages, type LetterInput } from '../server/ini-letter.js';
import { buildPdf } from '../server/pdf.js';
import { speakAtHome } from '../server/language.js';

/** The letters are signed by hand: whoever signs must be able to read them (DEFAULT_LANGUAGE). */
const key = (version: string) => ({ version, label: version, modulus: Buffer.alloc(256, 0xab), exponent: Buffer.from('010001', 'hex'), digestFormatted: Array(32).fill('0A').join(' ') });
const input: LetterInput = {
  connection: { display_name: 'Hausbank', host_id: 'HOST', partner_id: 'PARTNER1', user_id: 'USER1', ebics_version: 'H005' },
  keys: [key('A006'), key('X002'), key('E002')],
  date: '2026-08-30',
};
/** The words on the pages: each literal of the PDF, its WinAnsi escapes read back. */
const words = () =>
  [...buildPdf(renderLetterPages(input)).toString('latin1').matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) =>
    m[1]!.replace(/\\(\d{3})/g, (_, o: string) => ({ 0x96: '–' })[parseInt(o, 8)] ?? String.fromCharCode(parseInt(o, 8))).replace(/\\([()\\])/g, '$1'),
  );

afterEach(() => speakAtHome('en'));

describe('the INI and HIA letters', () => {
  it('are in the company’s language, with the same facts on them', async () => {
    const english = words();
    expect(english).toEqual(expect.arrayContaining(['EBICS INI Letter', 'EBICS HIA Letter', 'Date']));
    await speakAtHome('de');
    const german = words();
    expect(german).toEqual(expect.arrayContaining(['EBICS INI-Brief', 'EBICS HIA-Brief', 'Kunden-ID', 'Teilnehmer-ID', 'Datum', '30.08.2026', 'Unterschrift des Kontoinhabers']));
    expect(german).toContain('Ich bestätige die obigen öffentlichen Schlüssel für meinen EBICS-Zugang und bitte um deren Freischaltung.');
    expect(german).toContain('Schlüssel für die elektronische Unterschrift – er gibt Zahlungen frei');
    expect(german).toHaveLength(english.length);
    // Nothing of the English letter is left between the ids, the hex and the hash.
    const same = german.filter((w) => english.includes(w) && /[a-z]{3}/.test(w));
    expect([...new Set(same)].sort()).toEqual(['Exponent', 'Hausbank', 'Modulus']);
  });
});
