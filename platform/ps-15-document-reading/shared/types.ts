/** Shared shapes of PS-15's API. */

export interface FieldError {
  field: string;
  message: string;
}

/** PS-04's classes of approved models. */
export const TIERS = ['small', 'medium', 'large'] as const;
export type Tier = (typeof TIERS)[number];
export const isTier = (v: unknown): v is Tier => typeof v === 'string' && (TIERS as readonly string[]).includes(v);

/** What PS-04 said about a read by class: which model answered, which were passed over. */
export interface Routing {
  tier: Tier;
  fallback_used: boolean;
  skipped: { model_id: number; label: string; reason: string }[];
}

// ── Reading a supplier invoice ──────────────────────────────────────────

/**
 * How sure a field is:
 *   exact    read from a structured e-invoice (XRechnung, ZUGFeRD, UBL, ebInterface)
 *   found    read from the text next to a label that names it
 *   derived  computed from other fields (gross − tax, issue date + payment term)
 *   guess    a pattern without a label (the supplier's name from its legal form)
 *   model    read by a vision/language model — check it against the document
 *   doubtful read by a model, and the document's own label says something else
 */
export const FIELD_CONFIDENCES = ['exact', 'found', 'derived', 'guess', 'model', 'doubtful'] as const;
export type FieldConfidence = (typeof FIELD_CONFIDENCES)[number];

export const EXTRACTION_SOURCES = ['e-invoice', 'text', 'model'] as const;
export type ExtractionSource = (typeof EXTRACTION_SOURCES)[number];

export type EInvoiceSyntax = 'cii' | 'ubl' | 'ebinterface';

export interface ExtractedFields {
  document_type: 'invoice' | 'credit_note';
  supplier_name: string | null;
  supplier_vat_id: string | null;
  /** Normalized (no spaces, upper case). */
  iban: string | null;
  bic: string | null;
  invoice_number: string | null;
  issue_date: string | null;
  due_date: string | null;
  currency: string | null;
  net_cents: number | null;
  tax_cents: number | null;
  gross_cents: number | null;
  /** What is still to pay — below the gross when something was prepaid. */
  payable_cents: number | null;
  /** The buyer's purchase order (EN 16931 BT-13), not the buyer reference. */
  po_number: string | null;
  payment_reference: string | null;
}

export interface ExtractedLine {
  description: string;
  /** The supplier's article number (EN 16931 BT-155) — what a PO line's SKU is compared with. */
  item_id: string | null;
  quantity: number | null;
  unit_code: string | null;
  unit_price_cents: number | null;
  net_cents: number | null;
  vat_rate: number | null;
}

export interface InvoiceExtraction {
  source: ExtractionSource;
  /** The e-invoice syntax, when the source is one. */
  syntax: EInvoiceSyntax | null;
  /** True when the XML came out of a PDF (ZUGFeRD / Factur-X). */
  embedded: boolean;
  /**
   * Who read it: `none` when no model was asked (an e-invoice, the labels);
   * otherwise as PS-04 said — a vendor by name, or for a read by class the
   * model's connection kind (`local`: PS-14 on this server).
   */
  provider: string;
  model: string | null;
  /** Only when read by class: which model of the class answered, and which were passed over. */
  routing?: Routing;
  fields: ExtractedFields;
  confidence: Partial<Record<keyof ExtractedFields, FieldConfidence>>;
  lines: ExtractedLine[];
  /** What a person should look at before saving: inconsistent totals, a bad IBAN, a credit note … */
  warnings: string[];
  /** SHA-256 of the document bytes — lets the caller spot the same document twice. */
  document_sha256: string;
}

export interface ExtractInvoiceRequest {
  /** The document, base64 — PDF, XML, plain text, PNG or JPEG. */
  content_base64?: string;
  content_type?: string;
  filename?: string;
  /** Or the invoice's text, pasted. */
  text?: string;
  /** The caller's own identifiers, never taken as the supplier's. */
  own?: { names?: string[]; vat_ids?: string[]; ibans?: string[] };
  /** A vendor by name, through PS-04, for what has no structured data: a scan only with "anthropic". */
  provider?: string;
  /**
   * Or a class of PS-04's approved models (local ones first) to read a text
   * layer or pasted text. Not with `provider`. A scan still needs a vision model.
   */
  tier?: Tier;
}
