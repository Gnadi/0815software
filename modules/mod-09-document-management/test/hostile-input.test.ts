import { describe, expect, it } from 'vitest';
import { extract } from '../server/extract.js';
import { buildZip } from './helpers/files.js';

/**
 * An upload is a stranger's file, and one thread serves everybody. Each of
 * these held it for minutes or hours when a pattern started over at every
 * character; read in one pass they take milliseconds.
 */
const MB = 1024 * 1024;
const LIMIT_MS = 3000;

const msOf = (bytes: Buffer, type = '', name = ''): number => {
  const started = performance.now();
  extract(bytes, type, name);
  return performance.now() - started;
};

describe('a hostile upload is read in time proportional to its size', () => {
  it.each(['<', '<p ', '<script>', '<!--', '<style></style', ' ', '&', '</'])('HTML of %j', (piece) => {
    expect(msOf(Buffer.from(`<html>${piece.repeat(Math.floor((4 * MB) / piece.length))}`), 'text/html', 'x.html')).toBeLessThan(LIMIT_MS);
  });

  it.each<[string, string, string]>([
    ['Word, open tags', 'word/document.xml', '<w:p '],
    ['Word, breaks', 'word/document.xml', '<w:br '],
    ['PowerPoint, open tags', 'ppt/slides/slide1.xml', '<'],
    ['Excel, open rows', 'xl/worksheets/sheet1.xml', '<row>'],
    ['Excel, open cells', 'xl/worksheets/sheet1.xml', '<c '],
    ['Excel, open strings', 'xl/sharedStrings.xml', '<si>'],
  ])('%s', (_name, entry, piece) => {
    const zip = buildZip([
      { name: { word: 'word/document.xml', xl: 'xl/workbook.xml', ppt: 'ppt/presentation.xml' }[entry.split('/')[0]!]!, data: '<x/>' },
      { name: entry, data: piece.repeat(Math.floor((4 * MB) / piece.length)) },
    ]);
    expect(msOf(zip)).toBeLessThan(LIMIT_MS);
  });

  it.each<[string, string]>([
    ['digits', '1'.repeat(4 * MB)],
    ['digits and spaces', '1 1 '.repeat(MB)],
    ['objects that never end', '1 0 obj '.repeat(400_000)],
    ['objects, and one late stream', `${'1 0 obj 1 endobj '.repeat(200_000)}stream`],
    ['open dictionaries', '1 0 obj <<'.repeat(200_000)],
  ])('PDF of %s', (_name, body) => {
    expect(msOf(Buffer.from(`%PDF-1.4\n${body}`))).toBeLessThan(LIMIT_MS);
  });

  it('a file past the time limit is stored without its text', () => {
    const r = extract(Buffer.from(`<html>${'<p>x</p>'.repeat(400_000)}`), 'text/html', 'x.html', 1);
    expect(r).toEqual({ format: 'binary', preview: 'none', status: 'failed', text: '' });
  });
});
