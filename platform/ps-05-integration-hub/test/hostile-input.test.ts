import { describe, expect, it } from 'vitest';
import { parseMessage } from '../server/mime.js';
import { TimeLimitError, withTimeLimit } from '../server/time-limit.js';
import { readableText } from '../server/web.js';

/**
 * Mail and web pages are written by strangers, and one thread serves every
 * module. Each of these inputs held it for minutes to hours when the patterns
 * started over at every `<` or space; read in one pass they take milliseconds.
 */
const MB = 1024 * 1024;
const LIMIT_MS = 2000;

const timed = <T>(fn: () => T): { ms: number; value: T } => {
  const started = performance.now();
  const value = fn();
  return { ms: performance.now() - started, value };
};

const mail = (headers: string, body: string) => Buffer.from(`From: a@example.com\r\nSubject: x\r\n${headers}\r\n\r\n${body}`, 'latin1');

describe('a hostile message is read in time proportional to its size', () => {
  it.each<[string, Buffer]>([
    ['HTML of nothing but <', mail('Content-Type: text/html', '<'.repeat(4 * MB))],
    ['HTML of unclosed script tags', mail('Content-Type: text/html', '<script>'.repeat(300_000))],
    ['HTML of unclosed list items', mail('Content-Type: text/html', '<li '.repeat(500_000))],
    ['HTML of spaces', mail('Content-Type: text/html', `${' '.repeat(4 * MB)}x`)],
    ['plain text of spaces', mail('Content-Type: text/plain', `${' '.repeat(4 * MB)}x`)],
    ['quoted-printable of spaces', mail('Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable', `${' '.repeat(4 * MB)}x`)],
    ['a sender of <', mail(`Reply-To: ${'<'.repeat(200_000)}`, 'x')],
    ['a sender of @', mail(`Reply-To: ${'a@'.repeat(100_000)}`, 'x')],
    ['a date of spaces', mail(`Date: ${'( '.repeat(100_000)}`, 'x')],
    ['references of <', mail(`References: ${'<a@'.repeat(70_000)}`, 'x')],
    ['a subject of half encoded words', mail(`Subject: ${'=?utf-8?q?'.repeat(20_000)}`, 'x')],
  ])('%s', (_name, raw) => {
    expect(timed(() => parseMessage(raw)).ms).toBeLessThan(LIMIT_MS);
  });
});

describe('a hostile page is read in time proportional to its size', () => {
  const size = 3_000_000; // what web_read fetches at most
  it.each(['<', '<a ', '<script>', '<script></script>', '<svg></svg>', '<title>', '<!--', '<nav>', '<p hidden>', ' ', '&', '\n '])('%j, repeated', (piece) => {
    expect(timed(() => readableText(piece.repeat(Math.floor(size / piece.length)))).ms).toBeLessThan(LIMIT_MS);
  });
});

describe('withTimeLimit', () => {
  it('gives up on what would hold the thread, and passes everything else through', () => {
    const { ms, value } = timed(() => {
      try {
        withTimeLimit(100, () => '<'.repeat(400_000).replace(/<[^>]*>/g, ''));
        return null;
      } catch (err) {
        return err;
      }
    });
    expect(value).toBeInstanceOf(TimeLimitError);
    expect(ms).toBeLessThan(LIMIT_MS);
    expect(withTimeLimit(100, () => 42)).toBe(42);
    expect(() => withTimeLimit(100, () => { throw new RangeError('own'); })).toThrow(RangeError);
  });
});
