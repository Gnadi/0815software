import { createHash } from 'node:crypto';

/**
 * What a browser may hand back as a download (docs/AI-AGENTS-BROWSER.md § 6:
 * "Downloads … als Anhang an den Bericht").
 *
 * A download is a stranger's file. It comes out only after the person said
 * yes to the click that started it, and only when it is a kind of file a
 * report can carry without harm — told by its first bytes, not by the name
 * or the type the website claims. Anything else is discarded and recorded:
 * programs, scripts, web pages (an HTML or SVG file runs script where it is
 * opened), archives that could hide any of those, Office files with macros.
 * There is no virus scanner here; the kinds allowed are the ones a viewer
 * opens without running anything, and the module serves them only as
 * downloads.
 */

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES = 5;
export const MAX_TOTAL_BYTES = 25 * 1024 * 1024;

export type FileKind = 'application/pdf' | 'image/png' | 'image/jpeg' | 'text/csv' | 'text/plain' | 'application/xml' | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' | 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' | 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

export interface KeptFile {
  name: string;
  type: FileKind;
  size: number;
  sha256: string;
  content: Buffer;
}

const OFFICE: Record<string, FileKind> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** A name safe to show and to save under: no path, no control characters, a sane length. */
export function safeName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '_').replace(/^\.+/, '').trim().slice(0, 120);
  return clean || 'download';
}

const extOf = (name: string) => /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? '';

/** Text a person can open as such: UTF-8, no NUL bytes, no markup that a viewer might run. */
function plainText(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 64 * 1024));
  if (text.includes('�')) return false;
  return !/<\s*(script|html|svg|iframe|object)\b/i.test(text);
}

/** The kind of file, from its bytes (and, where bytes alone cannot tell, its name); null when it may not leave. */
export function kindOf(name: string, bytes: Buffer): { kind: FileKind } | { refused: string } {
  const ext = extOf(name);
  const head = bytes.subarray(0, 8);
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return { kind: 'application/pdf' };
  if (head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: 'image/png' };
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { kind: 'image/jpeg' };
  if (head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    // A ZIP: only the three Office formats, recognised by their own parts, without macros.
    const office = OFFICE[ext];
    const listing = bytes.toString('latin1');
    if (!office || !listing.includes('[Content_Types].xml')) return { refused: 'an archive' };
    if (/vbaProject\.bin|activeX/i.test(listing)) return { refused: 'an Office file with macros or ActiveX' };
    return { kind: office };
  }
  if (head.subarray(0, 2).toString('latin1') === 'MZ' || head.subarray(1, 4).toString('latin1') === 'ELF' || head.subarray(0, 4).equals(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]))) {
    return { refused: 'a program' };
  }
  if (!plainText(bytes)) return { refused: 'not a kind of file a report carries' };
  const start = bytes.subarray(0, 512).toString('utf8').replace(/^﻿/, '').trimStart();
  if (ext === 'xml' || start.startsWith('<?xml')) {
    // E-invoices and the like. A document type declaration could define entities: refused.
    return /<!DOCTYPE|<!ENTITY/i.test(bytes.toString('utf8')) ? { refused: 'XML with a document type declaration' } : { kind: 'application/xml' };
  }
  if (start.startsWith('<')) return { refused: 'markup' };
  if (ext === 'csv') return { kind: 'text/csv' };
  if (ext === 'txt' || ext === '') return { kind: 'text/plain' };
  return { refused: `a .${ext} file` };
}

/** Whether one more file may leave this session, and as what. */
export function admit(rawName: string, bytes: Buffer, kept: readonly KeptFile[]): { file: KeptFile } | { refused: string; name: string } {
  const name = safeName(rawName);
  if (bytes.length === 0) return { refused: 'empty', name };
  if (bytes.length > MAX_FILE_BYTES) return { refused: `larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`, name };
  if (kept.length >= MAX_FILES) return { refused: `more than ${MAX_FILES} files in one run`, name };
  if (kept.reduce((n, f) => n + f.size, 0) + bytes.length > MAX_TOTAL_BYTES) return { refused: `more than ${MAX_TOTAL_BYTES / 1024 / 1024} MB in one run`, name };
  const kind = kindOf(name, bytes);
  if ('refused' in kind) return { refused: kind.refused, name };
  return { file: { name, type: kind.kind, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), content: bytes } };
}
