import { describe, expect, it } from 'vitest';
import { readInvoiceText } from '../server/invoice-text.js';
import { embeddedInvoiceXml, pdfStreams, pdfText } from '../server/pdf-read.js';
import { parseXml, XmlError } from '../server/xml.js';

/**
 * A supplier's document is a stranger's file, up to 10 MB of it, and one
 * thread reads for everybody. Each of these held it for minutes or hours when
 * a pattern started over at every character; in one pass they take
 * milliseconds.
 */
const MB = 1024 * 1024;
const LIMIT_MS = 2500;

const msOf = (fn: () => unknown): number => {
  const started = performance.now();
  fn();
  return performance.now() - started;
};

const refused = (xml: string) => () => {
  expect(() => parseXml(xml)).toThrow(XmlError);
};

describe('XML', () => {
  it('attributes are read once, not from every character', () => {
    expect(msOf(refused(`<a ${'x'.repeat(5 * MB)}=>`))).toBeLessThan(LIMIT_MS);
    expect(msOf(refused(`<a ${'x="'.repeat(MB)}>`))).toBeLessThan(LIMIT_MS);
    expect(msOf(() => parseXml(`<a ${'x'.repeat(5 * MB)}/>`))).toBeLessThan(LIMIT_MS);
  });

  it('namespaces are inherited, not copied to every element', () => {
    const declared = Array.from({ length: 20_000 }, (_, i) => `xmlns:n${i}="urn:${i}"`).join(' ');
    const doc = `<n7:a ${declared}>${'<n19999:b/>'.repeat(50_000)}</n7:a>`;
    let root: ReturnType<typeof parseXml> | undefined;
    expect(msOf(() => (root = parseXml(doc)))).toBeLessThan(LIMIT_MS);
    expect(root).toMatchObject({ name: 'a', ns: 'urn:7' });
    expect(root!.children[49_999]).toMatchObject({ name: 'b', ns: 'urn:19999' });
  });

  it('nesting has an end', () => {
    refused(`${'<a>'.repeat(100_000)}${'</a>'.repeat(100_000)}`)();
  });
});

describe('PDF', () => {
  const read = (pdf: string) => () => {
    const streams = pdfStreams(Buffer.from(pdf, 'latin1'));
    embeddedInvoiceXml(streams);
    pdfText(streams);
  };
  const page = (content: string) => `%PDF-1.4\n1 0 obj << >> stream\nBT ${content} ET\nendstream endobj`;

  it.each<[string, string]>([
    ['as many baselines as fragments', page(Array.from({ length: 200_000 }, (_, i) => `0 ${(i % 2 ? 1 : -1) * i * 3} Td (x) Tj`).join(' '))],
    ['every fragment on one baseline', page('(x) Tj '.repeat(300_000))],
    ['names', page('/'.repeat(3 * MB))],
    ['open strings', page('('.repeat(3 * MB))],
    ['streams without an object', `%PDF-1.4\n${'stream\nendstream '.repeat(150_000)}`],
    ['one object, many streams', `%PDF-1.4\n1 0 obj ${'<</Filter/X>>stream\nendstream '.repeat(100_000)}`],
  ])('%s', (_name, pdf) => {
    expect(msOf(read(pdf))).toBeLessThan(LIMIT_MS);
  });
});

describe('text', () => {
  it.each(['1', '1.234', ' ', '\t', '1 ', 'Rechnung ', 'AT', 'Rechnungsnummer: ', '01.'])('%j, repeated', (piece) => {
    expect(msOf(() => readInvoiceText(piece.repeat(Math.floor((10 * MB) / piece.length))))).toBeLessThan(LIMIT_MS);
    expect(msOf(() => readInvoiceText(`${piece.repeat(50)}\n`.repeat(20_000)))).toBeLessThan(LIMIT_MS);
  });
});
