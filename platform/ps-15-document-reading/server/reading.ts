import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { EInvoiceSyntax, ExtractedFields, ExtractedLine, ExtractInvoiceRequest, FieldConfidence, InvoiceExtraction, Routing } from '../shared/types.js';
import { msg } from '../shared/i18n.js';
import { nowIso } from './auth.js';
import type { AiPlatform } from './ai.js';
import { decimalCents, readEInvoice, syntaxOf } from './einvoice-read.js';
import { DomainError } from './errors.js';
import { amountPrinted, emptyFields, firstDate, ibanValid, readInvoiceText, textPrinted, type OwnIdentity } from './invoice-text.js';
import { day, houseLanguage, said, t } from './language.js';
import { embeddedInvoiceXml, isPdf, pdfStreams, pdfText } from './pdf-read.js';
import { TimeLimitError, withTimeLimit } from './time-limit.js';
import { parseXml, XmlError } from './xml.js';

/**
 * Reading a supplier invoice into fields a person then checks and saves —
 * the incoming side of what MOD-04 writes as e-invoices.
 *
 * In order of trust, and the first that applies wins:
 *
 *   1. A structured e-invoice — XML, or embedded in a PDF (ZUGFeRD /
 *      Factur-X). Read exactly; no model is ever asked what an XML says.
 *   2. Text — a generated PDF's text layer, or pasted text. Read with
 *      labelled patterns by default (deterministic, offline), or by a model
 *      through PS-04 when the caller asks for a vendor by name or for a class
 *      of approved models (local ones first, so the invoice need not leave
 *      the server).
 *   3. Pixels — a scan or a photo. Only a vision model reads those, through
 *      PS-04. Without one the answer is a refusal that says so: the default
 *      never invents an invoice it cannot see.
 *
 * PS-04 knows no invoice. This file holds what one is: the prompt, the
 * fields as a JSON Schema, and every check on what comes back. PS-04 only
 * decides which model may read it, and keeps the budget and the call log.
 *
 * Nothing here saves a bill. The result is a proposal with a confidence per
 * field and warnings; the module shows it, a person corrects and saves, and
 * the write carries that person's name. The log keeps *that* a document was
 * read and how — its hash, the route taken, which fields came out — never
 * what it said: supplier names, amounts and bank accounts stay in the module
 * that owns the bill (docs/PII-MAP.md).
 */


const MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

interface Read {
  source: InvoiceExtraction['source'];
  syntax: EInvoiceSyntax | null;
  embedded: boolean;
  provider: string;
  model: string | null;
  routing?: Routing;
  fields: ExtractedFields;
  confidence: InvoiceExtraction['confidence'];
  lines: ExtractedLine[];
  warnings: string[];
}

function sniffType(data: Buffer, declared: string | undefined, filename: string | undefined): string {
  if (isPdf(data)) return 'application/pdf';
  if (data[0] === 0x89 && data.subarray(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (data.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  const head = data.subarray(0, 200).toString('utf8').replace(/^﻿/, '').trimStart();
  if (head.startsWith('<')) return 'application/xml';
  if (declared && /^text\//.test(declared)) return 'text/plain';
  if (filename && /\.(txt|text)$/i.test(filename)) return 'text/plain';
  // Valid UTF-8 without control bytes is text; anything else we cannot read.
  const text = data.toString('utf8');
  return !text.includes('�') && !/[\x00-\x08\x0e-\x1f]/.test(text) ? 'text/plain' : 'application/octet-stream';
}

/** What taking one document apart may take. Real invoices take milliseconds. */
const READ_LIMIT_MS = 5_000;

function within<T>(fn: () => T): T {
  try {
    return withTimeLimit(READ_LIMIT_MS, fn);
  } catch (err) {
    if (err instanceof TimeLimitError) throw new DomainError(422, `The document could not be read: ${err.message}`);
    throw err;
  }
}

function fromEInvoice(xml: string, embedded: boolean): Read | null {
  let root;
  try {
    root = parseXml(xml);
  } catch (err) {
    if (err instanceof XmlError) throw new DomainError(422, `The XML is not well-formed: ${err.message}`);
    throw err;
  }
  const syntax = syntaxOf(root);
  if (!syntax) return null;
  const { fields, lines } = readEInvoice(root, syntax);
  const confidence: Read['confidence'] = {};
  for (const [key, value] of Object.entries(fields)) if (value !== null) confidence[key as keyof ExtractedFields] = 'exact';
  return { source: 'e-invoice', syntax, embedded, provider: 'none', model: null, fields, confidence, lines, warnings: [] };
}

// ── A model reading the document ────────────────────────────────────────

const FIELD_PROMPT = `You read one supplier invoice and answer with ONE JSON object, nothing else:
{"document_type":"invoice"|"credit_note","supplier_name":string|null,"supplier_vat_id":string|null,
"iban":string|null,"bic":string|null,"invoice_number":string|null,"issue_date":"YYYY-MM-DD"|null,
"due_date":"YYYY-MM-DD"|null,"currency":"EUR"|...|null,"net":"1234.56"|null,"tax":"1234.56"|null,
"gross":"1234.56"|null,"payable":"1234.56"|null,"po_number":string|null,"payment_reference":string|null,
"lines":[{"description":string,"item_id":string|null,"quantity":number|null,"unit":string|null,
"unit_price":"12.50"|null,"net":"125.00"|null,"vat_rate":number|null}]}
Rules: copy values exactly as printed; amounts as decimal strings with a dot; null when the invoice
does not show a value — never estimate. The supplier is who issued the invoice, not who receives it.`;

/** FIELD_PROMPT's object as a schema: PS-04 forces it on a class's models (PS-14 as the engine's output format). */
const nullable = (type: string) => ({ type: [type, 'null'] });
const FIELD_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    document_type: { type: 'string', enum: ['invoice', 'credit_note'] },
    ...Object.fromEntries(
      ['supplier_name', 'supplier_vat_id', 'iban', 'bic', 'invoice_number', 'issue_date', 'due_date', 'currency', 'net', 'tax', 'gross', 'payable', 'po_number', 'payment_reference'].map(
        (k) => [k, nullable('string')],
      ),
    ),
    lines: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          description: { type: 'string' },
          item_id: nullable('string'),
          quantity: nullable('number'),
          unit: nullable('string'),
          unit_price: nullable('string'),
          net: nullable('string'),
          vat_rate: nullable('number'),
        },
        required: ['description'],
      },
    },
  },
  required: ['document_type', 'supplier_name', 'invoice_number', 'issue_date', 'due_date', 'currency', 'net', 'tax', 'gross', 'iban', 'lines'],
};

function ownHint(own: OwnIdentity): string {
  const parts = [...(own.names ?? []), ...(own.vat_ids ?? []), ...(own.ibans ?? [])].filter(Boolean);
  return parts.length > 0 ? `\nThe RECIPIENT (not the supplier) is: ${parts.join(', ')}.` : '';
}

/** A model's answer, held to the same shapes as everything else. */
export function fieldsFromModel(data: Record<string, unknown> | null): { fields: ExtractedFields; confidence: Read['confidence']; lines: ExtractedLine[] } {
  const raw: Record<string, unknown> = data ?? {};
  const str = (k: string, max = 200) => (typeof raw[k] === 'string' && (raw[k] as string).trim() !== '' ? (raw[k] as string).trim().slice(0, max) : null);
  const money = (k: string) => (typeof raw[k] === 'number' ? decimalCents(String(raw[k])) : decimalCents(str(k)?.replace(/[^\d.-]/g, '') ?? null));
  const date = (k: string) => {
    const v = str(k);
    return v ? firstDate(v) : null;
  };
  const fields: ExtractedFields = {
    ...emptyFields(),
    document_type: raw.document_type === 'credit_note' ? 'credit_note' : 'invoice',
    supplier_name: str('supplier_name'),
    supplier_vat_id: str('supplier_vat_id', 30)?.replace(/\s+/g, '').toUpperCase() ?? null,
    iban: str('iban', 40)?.replace(/\s+/g, '').toUpperCase() ?? null,
    bic: str('bic', 11)?.replace(/\s+/g, '').toUpperCase() ?? null,
    invoice_number: str('invoice_number', 64),
    issue_date: date('issue_date'),
    due_date: date('due_date'),
    currency: str('currency', 3)?.toUpperCase() ?? null,
    net_cents: money('net'),
    tax_cents: money('tax'),
    gross_cents: money('gross'),
    payable_cents: money('payable'),
    po_number: str('po_number', 40),
    payment_reference: str('payment_reference', 140),
  };
  const confidence: Read['confidence'] = {};
  for (const [key, value] of Object.entries(fields)) if (value !== null && key !== 'document_type') confidence[key as keyof ExtractedFields] = 'model';
  // Lines, held to the same shapes; one without a description is not a line.
  const rawLines = Array.isArray(raw.lines) ? (raw.lines as unknown[]).slice(0, 500) : [];
  const lines = rawLines
    .filter((l): l is Record<string, unknown> => typeof l === 'object' && l !== null)
    .map((l): ExtractedLine => {
      const text = (k: string, max: number) => (typeof l[k] === 'string' && (l[k] as string).trim() !== '' ? (l[k] as string).trim().slice(0, max) : null);
      const cents = (k: string) => (typeof l[k] === 'number' ? decimalCents(String(l[k])) : decimalCents(text(k, 30)?.replace(/[^\d.-]/g, '') ?? null));
      const number = (k: string) => (typeof l[k] === 'number' && Number.isFinite(l[k]) ? (l[k] as number) : null);
      return {
        description: text('description', 300) ?? '',
        item_id: text('item_id', 64),
        quantity: number('quantity'),
        unit_code: text('unit', 10),
        unit_price_cents: cents('unit_price'),
        net_cents: cents('net'),
        vat_rate: number('vat_rate'),
      };
    })
    .filter((l) => l.description !== '');
  return { fields, confidence, lines };
}

/** The fields as a warning names them, in the company's language like the warning. */
const NAMES: Partial<Record<keyof ExtractedFields, string>> = {
  iban: msg('IBAN'),
  invoice_number: msg('invoice number'),
  net_cents: msg('net amount'),
  tax_cents: msg('tax'),
  gross_cents: msg('gross amount'),
  payable_cents: msg('amount to pay'),
  issue_date: msg('invoice date'),
  due_date: msg('due date'),
};
const named = (key: keyof ExtractedFields): string => said(NAMES[key] ?? key);
const show = (key: keyof ExtractedFields, value: string | number): string =>
  key.endsWith('_cents') ? eur(value as number) : key.endsWith('_date') ? day(String(value)) : String(value);

/**
 * A model that read a text is held to that text. A small model slips a digit,
 * and hidden text in a PDF can tell any model what to answer; both came
 * through as long as the numbers added up. Now what is nowhere on the
 * document stays empty, and what the label reader sees differently is marked
 * — the person decides, but never without being told.
 */
export function heldToText(read: Read, text: string, own: OwnIdentity): Read {
  const fields: ExtractedFields = { ...read.fields };
  const confidence = { ...read.confidence };
  const warnings = [...read.warnings];

  const ours = new Set((own.ibans ?? []).map((i) => i.replace(/\s+/g, '').toUpperCase()));
  for (const key of ['iban', 'invoice_number', 'net_cents', 'tax_cents', 'gross_cents', 'payable_cents'] as const) {
    const value = fields[key];
    // Zero is what "no tax" is written as, and rarely printed.
    if (value === null || value === 0) continue;
    const printed = typeof value === 'number' ? amountPrinted(text, value) : textPrinted(text, value);
    const read = { value: show(key, value), field: named(key) };
    if (!printed) warnings.push(t('The model read {value} as {field}, which is not on the document — left empty, type it from the invoice', read));
    else if (key === 'iban' && ours.has(value as string)) warnings.push(t('The model read {value} as {field}, which is your own — left empty, type it from the invoice', read));
    else continue;
    (fields as unknown as Record<string, unknown>)[key] = null;
    delete confidence[key];
  }

  const labels = readInvoiceText(text, own);
  for (const key of ['iban', 'invoice_number', 'net_cents', 'tax_cents', 'gross_cents', 'issue_date', 'due_date'] as const) {
    const value = fields[key];
    const label = labels.fields[key];
    if (value === null || label === null || value === label || labels.confidence[key] !== 'found') continue;
    confidence[key] = 'doubtful';
    warnings.push(t('The model read {value} as {field}, the label on the invoice says {label} — compare before paying', { value: show(key, value), field: named(key), label: show(key, label) }));
  }
  return { ...read, fields, confidence, warnings };
}

// ── Checks every route gets ─────────────────────────────────────────────

function check(read: Read): string[] {
  const f = read.fields;
  const out = [...read.warnings];
  if (f.document_type === 'credit_note' && !out.includes(t('This reads as a credit note, not an invoice — it is money owed to you'))) {
    out.push(t('This is a credit note, not an invoice — it is money owed to you'));
  }
  if (f.iban && !ibanValid(f.iban)) out.push(t('The IBAN {iban} fails its check digits — do not pay to it before comparing with the document', { iban: f.iban }));
  if (f.net_cents !== null && f.tax_cents !== null && f.gross_cents !== null && f.net_cents + f.tax_cents !== f.gross_cents) {
    out.push(t('Net {net} + tax {tax} is not the gross {gross}', { net: eur(f.net_cents), tax: eur(f.tax_cents), gross: eur(f.gross_cents) }));
  }
  if (f.payable_cents !== null && f.gross_cents !== null && f.payable_cents !== f.gross_cents) {
    out.push(t('Only {payable} of {gross} is still to pay — something was prepaid or deducted', { payable: eur(f.payable_cents), gross: eur(f.gross_cents) }));
  }
  if (read.lines.length > 0 && f.net_cents !== null && read.lines.every((l) => l.net_cents !== null)) {
    const sum = read.lines.reduce((acc, l) => acc + l.net_cents!, 0);
    // Not an error by itself: EN 16931 allows allowances and charges on the whole invoice (BT-107/108).
    if (sum !== f.net_cents) out.push(t('The lines add up to {sum} net, the invoice says {net} — an allowance or charge on the whole invoice?', { sum: eur(sum), net: eur(f.net_cents) }));
  }
  if (f.currency && f.currency !== 'EUR') out.push(t('The invoice is in {currency}, not EUR', { currency: f.currency }));
  if (f.issue_date && f.due_date && f.due_date < f.issue_date) out.push(t('The due date is before the invoice date'));
  const missing = (['invoice_number', 'gross_cents', 'due_date'] as const).filter((k) => f[k] === null);
  if (missing.length > 0) out.push(t('Not on the document or not readable: {fields}', { fields: missing.map(named).join(', ') }));
  return out;
}

/** 1,234.50 — or 1.234,50, as the company writes an amount. */
const eur = (c: number) => (c / 100).toLocaleString(houseLanguage(), { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ── The entry point ─────────────────────────────────────────────────────

const NEEDS_VISION_PDF = 'This PDF has no readable text layer (a scan?) — reading it takes a vision model: send provider "anthropic", configured on PS-04';
const NEEDS_VISION_IMAGE = 'Reading an image takes a vision model: send provider "anthropic", configured on PS-04';

export async function readInvoice(db: Database.Database, ai: AiPlatform | null, req: ExtractInvoiceRequest, now: number): Promise<InvoiceExtraction> {
  const own: OwnIdentity = req.own ?? {};
  let data: Buffer;
  if (typeof req.content_base64 === 'string' && req.content_base64 !== '') {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(req.content_base64)) throw new DomainError(422, 'Validation failed', [{ field: 'content_base64', message: 'is not base64' }]);
    data = Buffer.from(req.content_base64, 'base64');
  } else if (typeof req.text === 'string' && req.text.trim() !== '') {
    data = Buffer.from(req.text, 'utf8');
  } else {
    throw new DomainError(422, 'Validation failed', [{ field: 'content_base64', message: 'Send the document (content_base64) or its text (text)' }]);
  }
  if (data.length === 0) throw new DomainError(422, 'The document is empty');
  if (data.length > MAX_BYTES) throw new DomainError(413, `The document is larger than ${MAX_BYTES / 1024 / 1024} MB`);

  const type = typeof req.text === 'string' && !req.content_base64 ? 'text/plain' : sniffType(data, req.content_type, req.filename);
  if (req.tier !== undefined && req.provider !== undefined) {
    throw new DomainError(422, 'Validation failed', [{ field: 'tier', message: 'send provider or tier, not both' }]);
  }
  const wantsModel = req.tier !== undefined || req.provider !== undefined;
  // Asked for a model with nowhere to ask: said out loud, never swapped for
  // the labels — the person chose a model because the labels were not enough.
  if (wantsModel && !ai) throw new DomainError(422, 'No AI platform is configured — set AI_URL to read with a model');
  const route = req.tier !== undefined ? { tier: req.tier } : { provider: req.provider };
  const instructions = FIELD_PROMPT + ownHint(own);
  const byModel = async (input: { text: string } | { content_base64: string; content_type: string }): Promise<Read> => {
    const answer = await ai!.extract({ instructions, schema: FIELD_SCHEMA, ...input, ...route, personal_data: true });
    const { fields, confidence, lines } = fieldsFromModel(answer.data);
    return { source: 'model', syntax: null, embedded: false, provider: answer.provider, model: answer.model, ...(answer.routing ? { routing: answer.routing } : {}), fields, confidence, lines, warnings: [] };
  };

  let read: Read | null = null;
  let text = '';
  if (type === 'application/xml') {
    read = within(() => fromEInvoice(data.toString('utf8'), false));
    if (!read) throw new DomainError(422, 'This XML is not an e-invoice (CII, UBL or ebInterface)');
  } else if (type === 'application/pdf') {
    [read, text] = within((): [Read | null, string] => {
      const streams = pdfStreams(data);
      const xml = embeddedInvoiceXml(streams);
      const structured = xml ? fromEInvoice(xml, true) : null;
      return [structured, structured ? '' : pdfText(streams)];
    });
  } else if (type === 'text/plain') {
    text = data.toString('utf8');
  } else if (!IMAGE_TYPES.has(type)) {
    throw new DomainError(415, 'Send a PDF, an e-invoice XML, text, or a PNG/JPEG image');
  }

  if (!read && text.trim() !== '') {
    if (wantsModel) {
      const answered = await byModel({ text: text.slice(0, 40_000) });
      read = within(() => heldToText(answered, text, own));
    }
    else {
      const found = within(() => readInvoiceText(text, own));
      read = { source: 'text', syntax: null, embedded: false, provider: 'none', model: null, ...found, lines: [] };
    }
  }

  if (!read) {
    // Pixels: a scan, a photo, or a PDF whose text we cannot read. PS-04
    // refuses what its route cannot see (a class reads text only).
    if (!wantsModel) throw new DomainError(422, type === 'application/pdf' ? NEEDS_VISION_PDF : NEEDS_VISION_IMAGE);
    read = await byModel({ content_base64: data.toString('base64'), content_type: type });
  }

  const sha = createHash('sha256').update(data).digest('hex');
  const warnings = check(read);
  const found = Object.entries(read.fields)
    .filter(([k, v]) => v !== null && k !== 'document_type')
    .map(([k]) => k);
  db.prepare(
    'INSERT INTO readings (document_sha256, source, syntax, embedded, provider, model, fields_found, warning_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(sha, read.source, read.syntax, read.embedded ? 1 : 0, read.provider, read.model, found.join(','), warnings.length, nowIso(now));

  return {
    source: read.source,
    syntax: read.syntax,
    embedded: read.embedded,
    provider: read.provider,
    model: read.model,
    ...(read.routing ? { routing: read.routing } : {}),
    fields: read.fields,
    confidence: read.confidence as Partial<Record<keyof ExtractedFields, FieldConfidence>>,
    lines: read.lines,
    warnings,
    document_sha256: sha,
  };
}
