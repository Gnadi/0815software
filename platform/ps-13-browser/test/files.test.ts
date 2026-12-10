import { describe, expect, it } from 'vitest';
import { admit, kindOf, MAX_FILES, safeName, type KeptFile } from '../server/files.js';

/** What may come down from a website to a report (server/files.ts). */

const zip = (...parts: string[]) => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(parts.join('\0'), 'latin1')]);

describe('the kinds of file a report carries', () => {
  it('knows them by their bytes, not their name', () => {
    expect(kindOf('x.bin', Buffer.from('%PDF-1.7'))).toEqual({ kind: 'application/pdf' });
    expect(kindOf('a.pdf', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toEqual({ kind: 'image/png' });
    expect(kindOf('a', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toEqual({ kind: 'image/jpeg' });
    expect(kindOf('liste.csv', Buffer.from('Artikel;Preis\nSchraube;0,10\n'))).toEqual({ kind: 'text/csv' });
    expect(kindOf('rechnung.xml', Buffer.from('<?xml version="1.0"?><Invoice/>'))).toEqual({ kind: 'application/xml' });
    expect(kindOf('Liste.xlsx', zip('[Content_Types].xml', 'xl/workbook.xml'))).toMatchObject({ kind: expect.stringContaining('spreadsheetml') });
  });

  it('refuses programs, web pages, archives, macros and entity tricks', () => {
    expect(kindOf('invoice.pdf', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(10)]))).toEqual({ refused: 'a program' });
    expect(kindOf('x.txt', Buffer.from('\x7fELF\x02'))).toMatchObject({ refused: expect.any(String) });
    expect(kindOf('page.html', Buffer.from('<html><script>alert(1)</script>'))).toMatchObject({ refused: expect.any(String) });
    expect(kindOf('bild.svg', Buffer.from('<svg onload="x()"/>'))).toMatchObject({ refused: expect.any(String) });
    expect(kindOf('notes.txt', Buffer.from('hello <script>x</script>'))).toMatchObject({ refused: expect.any(String) });
    expect(kindOf('daten.zip', zip('a.exe'))).toEqual({ refused: 'an archive' });
    expect(kindOf('makro.xlsx', zip('[Content_Types].xml', 'xl/vbaProject.bin'))).toEqual({ refused: 'an Office file with macros or ActiveX' });
    expect(kindOf('makro.xlsm', zip('[Content_Types].xml'))).toEqual({ refused: 'an archive' });
    expect(kindOf('bomb.xml', Buffer.from('<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>'))).toEqual({ refused: 'XML with a document type declaration' });
    expect(kindOf('skript.js', Buffer.from('alert(1)'))).toEqual({ refused: 'a .js file' });
  });

  it('bounds size, count and the run’s total, and cleans the name', () => {
    expect(safeName('../../etc/pass"wd')).toBe('pass_wd');
    expect(safeName('...')).toBe('download');
    expect(admit('a.txt', Buffer.alloc(0), [])).toMatchObject({ refused: 'empty' });
    expect(admit('a.txt', Buffer.alloc(11 * 1024 * 1024, 0x41), [])).toMatchObject({ refused: 'larger than 10 MB' });
    const kept = Array.from({ length: MAX_FILES }, () => ({ size: 1 }) as KeptFile);
    expect(admit('a.txt', Buffer.from('a'), kept)).toMatchObject({ refused: `more than ${MAX_FILES} files in one run` });
    const big = [{ size: 9 * 1024 * 1024 }, { size: 9 * 1024 * 1024 }] as KeptFile[];
    expect(admit('a.txt', Buffer.alloc(8 * 1024 * 1024, 0x41), big)).toMatchObject({ refused: 'more than 25 MB in one run' });
  });
});
