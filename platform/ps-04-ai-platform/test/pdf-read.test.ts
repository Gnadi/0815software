import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { pdfStreams, pdfText } from '../server/pdf-read.js';

/**
 * An uploaded PDF is untrusted: a Flate stream may claim far more than it
 * holds. What the reader inflates is capped per stream and per file, and a
 * stream past a cap is skipped like one that does not inflate — the file
 * yields less, never the process's memory.
 */

function pdf(...streams: Buffer[]): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')];
  streams.forEach((data, i) => {
    const z = deflateSync(data);
    parts.push(Buffer.from(`${i + 1} 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), z, Buffer.from('\nendstream\nendobj\n', 'latin1'));
  });
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'));
  return Buffer.concat(parts);
}

const page = (text: string, padding: number) => Buffer.from(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET${' '.repeat(padding)}`, 'latin1');

describe('inflating an uploaded PDF', () => {
  it('skips a stream that inflates past the per-stream cap', () => {
    const file = pdf(page('Rechnung', 200_000));
    expect(file.length).toBeLessThan(2_000);
    expect(pdfText(pdfStreams(file))).toContain('Rechnung');
    expect(pdfStreams(file, { perStreamBytes: 64 * 1024, totalBytes: 1024 * 1024 })).toEqual([]);
  });

  it('stops inflating once the whole file has used its budget', () => {
    const file = pdf(page('eins', 40_000), page('zwei', 40_000));
    expect(pdfStreams(file).map((s) => s.data.length)).toEqual([40_035, 40_035]);
    const capped = pdfStreams(file, { perStreamBytes: 64 * 1024, totalBytes: 64 * 1024 });
    expect(pdfText(capped)).toContain('eins');
    expect(pdfText(capped)).not.toContain('zwei');
  });

  it('a real bomb at the default caps: 64 MiB of zeros in ~64 KB yields nothing, without failing', () => {
    const file = pdf(Buffer.alloc(64 * 1024 * 1024));
    expect(file.length).toBeLessThan(200_000);
    expect(pdfStreams(file)).toEqual([]);
  });
});
