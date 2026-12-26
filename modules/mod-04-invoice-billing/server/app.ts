import express, { type NextFunction, type Request, type Response } from 'express';
import { msg } from '../shared/i18n.js';
import { hardeningMiddleware, type HardeningConfig } from './hardening.js';
import { inReadersLanguage } from './language.js';
import { requestError, rowsOf } from './request-errors.js';
import type Database from 'better-sqlite3';
import { fitsQuantityDecimals, LINE_ROUNDING, QUANTITY_DECIMALS } from '../shared/money.js';
import { VAT_RATES, vatRatesFor } from '../shared/vat.js';
import {
  EINVOICE_FORMAT_CHOICES,
  STATUSES,
  PAYMENT_REVERSAL_KINDS,
  type PaymentReversalKind,
  TAX_EXEMPTION_CATEGORIES,
  type EInvoiceFormatChoice,
  type FieldError,
  type InvoiceStatus,
  type TaxExemptionCategory,
} from '../shared/types.js';
import { isCountryCode } from '../shared/countries.js';
import { DEFAULT_UNIT, isUnitCode, UNIT_CODES, UNITS, type UnitCode } from '../shared/units.js';
import {
  assertIssuable,
  storeDocument,
  eInvoiceReadiness,
  freezeParties,
  invoiceParties,
  pdfParties,
  sellerParty,
  type EInvoiceDocument,
} from './einvoice-data.js';
import { issuedDocumentsOf, type IssuedDocument } from './issued-documents.js';
import type { EInvoiceFormat } from '../shared/ebinterface.js';
import {
  eInvoiceProblems,
  isCalendarDate,
  MISTYPED_LEITWEG,
  mistypedLeitweg,
  parseElectronicAddress,
  type EInvoiceModel,
} from '../shared/einvoice.js';
import { ebInterfaceProblems } from '../shared/ebinterface.js';
import {
  bmdExport,
  datevExport,
  DATEV_SUGGESTED,
  readSettings,
  REVENUE_KEYS,
  REVENUE_LABELS,
  settingsStamp,
  writeSettings,
} from './accounting-export.js';
import { readSellerSettings, SellerSource, writeSellerSettings } from './seller-settings.js';
import {
  accessOf,
  actorOf,
  checkCredentials,
  clearedCookie,
  requireAuth,
  sessionCookie,
  type AuthConfig,
  endSession,
  openSessions,
  revokeCookie,
  sessionRoutes,
  type SessionCheck,
  usesDefaultCredentials,
} from './auth.js';
import { peerMay, type PeerScope, type PeerTokens } from './peer-callers.js';
import { mountSubjectExport } from './subject-export.js';
import { subjectRules } from './subject-rows.js';
import { mountChangeLog } from './change-log.js';
import type { SellerConfig } from './config.js';
import { createHandoff, isRedeemPath, requestedAccess, signOutResponse } from './handoff.js';
import { parseSummaryContext } from '../shared/summary.js';
import { readPage } from './paging.js';
import { moduleSummary } from './summary.js';
import {
  cancelInvoice,
  createDraft,
  customerLedger,
  deleteDraft,
  DomainError,
  assertFinalizable,
  assertIssueDate,
  finalizeInvoice,
  getCustomer,
  getInvoice,
  highestNumberOf,
  invoiceDetail,
  listInvoicesPage,
  nowIso,
  numberTaken,
  recordPayment,
  reversePayment,
  todayIso,
  updateDraft,
  type DraftInput,
  type LineInput,
} from './invoices.js';
import {
  cancelBill,
  createBill,
  changeCreditorBankAccount,
  confirmCreditorBankAccount,
  createCreditor,
  creditorDetail,
  creditorHistory,
  createPaymentRun,
  deleteBill,
  deleteCreditor,
  discardRun,
  getBill,
  listBillsPage,
  listCreditors,
  listPaymentRuns,
  markBillPaid,
  markRunExecuted,
  payablesSummary,
  paymentConfig,
  paymentRunDetail,
  paymentRunFilename,
  paymentRunXml,
  beginSubmission,
  cancelSubmission,
  releaseUnsentRun,
  recordBankSubmission,
  updateBill,
  updateCreditor,
  type BillInput,
  type CreditorInput,
} from './bills.js';
import { MAX_AMOUNT_CENTS, MAX_REMITTANCE, sepaAmount } from '../shared/sepa.js';
import { BILL_STATUSES, INCOMING_STATES, type BillStatus, type PaymentRunDetail } from '../shared/types.js';
import { renderInvoicePdf } from './pdf.js';
import { issueCreditNote } from './credit-notes.js';
import { fmtEur } from '../shared/money.js';
import { checkBill, releaseMatch } from './bill-match.js';
import { expenseClaimsOverview, importExpenseClaim, reportExpensePayments } from './expense-claims.js';
import { MAIL_READ_TIMEOUT_MS, noopPlatform, OfferFetchError, PaymentNotSentError, type PaymentRunEventInfo, type PlatformHooks } from './platform.js';
import { proposeBill, readingRequest, readReadingSettings, validateReadingSettings, writeReadingSettings } from './bill-reading.js';
import { apply as applyReceivables, suggest } from './receivables.js';
import { importTransfer, MODULE_ID, type ImportResult } from './transfer-import.js';
import { sendSourceReports } from './source-reports.js';
import { archiveInvoice, archiveStatus } from './document-archive.js';
import { addBillDocument, billDocument, readIncomingDocument } from './bill-documents.js';
import { createBillMailboxPoller, readMailboxSettings, writeMailboxSettings } from './bill-mailbox.js';
import { billIncoming, documentToBill, getIncoming, incomingCounts, incomingFile, isIncomingState, listEmptyMails, listIncoming, reopenIncoming, setIncomingAside } from './incoming-documents.js';
import type { DocumentTransfer } from '../shared/transfer.js';
import { LOCAL_LOGIN, nullVerifier, type LoginMode, type LoginVerifier, deviceOf, secondFactorAnswer } from './sso.js';
import { likeTerm } from './invoices.js';
import {
  claimedCents,
  dunningOverview,
  dunningSettingsMeta,
  getDunningNotice,
  issueDunningNotice,
  readDunningSettings,
  renderDunningLetter,
  validateDunningSettings,
  writeDunningSettings,
} from './dunning.js';
import type { DunningNotice, DunningRunSkip } from '../shared/types.js';
import { RECURRING_INTERVALS, type RecurringInterval } from '../shared/types.js';
import {
  createTemplate,
  deleteTemplate,
  generateAll,
  generateDrafts,
  getTemplate,
  listTemplates,
  updateTemplate,
  type TemplateInput,
} from './recurring.js';
import { inboxHandler } from './inbox.js';
import { onlinePaymentsOf, reconcileInvoice, startOnlinePayment } from './online-payments.js';
import { collectInbox } from './inbox-rules.js';
import { MODULE_SLUG as INBOX_MODULE } from './access.js';
import { accessPolicy } from './access.js';
import { COOKIE_NAME } from './auth.js';
import { mountMcp } from './mcp.js';
import { MCP_SERVER, MCP_TOOLS } from './mcp-tools.js';

// ── Tiny validation helpers ────────────────────────────────────────────

function body(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null
    ? (req.body as Record<string, unknown>)
    : {};
}

function fail(details: FieldError[]): never {
  throw new DomainError(422, 'Validation failed', details);
}

function id(raw: unknown, field: string, errors: FieldError[]): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) errors.push({ field, message: `${field} must be a positive integer id` });
  return n;
}

function optText(raw: unknown, field: string, errors: FieldError[], maxLength = 200): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    errors.push({ field, message: `${field} must be a string` });
    return null;
  }
  if (raw.length > maxLength) errors.push({ field, message: `${field} must be at most ${maxLength} characters` });
  return raw;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function optDate(raw: unknown, field: string, errors: FieldError[]): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  // Date.parse alone rolls 2026-02-30 over to 2 March, and the impossible date
  // went into the invoice and its e-invoice, which no validator checks.
  if (typeof raw !== 'string' || !DATE_RE.test(raw) || !isCalendarDate(raw)) {
    errors.push({ field, message: `${field} must be a date in YYYY-MM-DD format` });
    return null;
  }
  return raw;
}

interface CustomerInput {
  name: string;
  email: string | null;
  vat_id: string | null;
  address: string | null;
  street: string | null;
  postcode: string | null;
  city: string | null;
  country_code: string | null;
  buyer_reference: string | null;
  einvoice_address: string | null;
  debtor_account: number | null;
  supplier_number: string | null;
  registration: string | null;
  einvoice_format: EInvoiceFormatChoice | null;
}

const CUSTOMER_COLUMNS = [
  'name', 'email', 'vat_id', 'address', 'street', 'postcode', 'city',
  'country_code', 'buyer_reference', 'einvoice_address', 'debtor_account', 'supplier_number',
  'einvoice_format', 'registration',
] as const;

function validateCustomer(input: Record<string, unknown>): CustomerInput {
  const errors: FieldError[] = [];
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '' || name.length > 160) errors.push({ field: 'name', message: 'Name is required (max 160 characters)' });
  const email = optText(input.email, 'email', errors, 160);
  if (email !== null && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(email)) {
    errors.push({ field: 'email', message: 'Email must look like an email address' });
  }
  const vat_id = optText(input.vat_id, 'vat_id', errors, 32);
  const address = optText(input.address, 'address', errors, 400);
  const street = optText(input.street, 'street', errors, 120);
  const postcode = optText(input.postcode, 'postcode', errors, 16);
  const city = optText(input.city, 'city', errors, 80);
  let country_code = optText(input.country_code, 'country_code', errors, 40);
  if (country_code !== null) {
    country_code = country_code.trim().toUpperCase();
    if (!isCountryCode(country_code)) {
      errors.push({
        field: 'country_code',
        message: country_code === 'UK' ? 'The ISO 3166 code of the United Kingdom is GB' : 'Country must be an ISO 3166 code such as DE or AT',
      });
    }
  }
  const buyer_reference = optText(input.buyer_reference, 'buyer_reference', errors, 200);
  const einvoice_address = optText(input.einvoice_address, 'einvoice_address', errors, 200);
  // Checked when it is saved, not when the first XRechnung is rendered: by
  // then an invoice may have been sent and frozen with the mistake in it.
  const parsedAddress = einvoice_address === null ? null : parseElectronicAddress(einvoice_address);
  if (einvoice_address !== null && parsedAddress === null) {
    errors.push({
      field: 'einvoice_address',
      message: 'An e-invoice address is an email address, a Leitweg-ID or a Peppol ID written scheme:identifier, e.g. 0088:4000001000005',
    });
  } else if (parsedAddress?.scheme === '0204' && mistypedLeitweg(parsedAddress.value)) {
    errors.push({ field: 'einvoice_address', message: `Leitweg-ID ${MISTYPED_LEITWEG}` });
  }
  if (parsedAddress?.scheme === '0204' && mistypedLeitweg(buyer_reference)) {
    errors.push({ field: 'buyer_reference', message: `Leitweg-ID ${MISTYPED_LEITWEG}` });
  }
  const supplier_number = optText(input.supplier_number, 'supplier_number', errors, 100);
  const registration = optText(input.registration, 'registration', errors, 80);
  let einvoice_format: EInvoiceFormatChoice | null = null;
  if (input.einvoice_format !== undefined && input.einvoice_format !== null && input.einvoice_format !== '') {
    if ((EINVOICE_FORMAT_CHOICES as readonly unknown[]).includes(input.einvoice_format)) {
      einvoice_format = input.einvoice_format as EInvoiceFormatChoice;
    } else {
      errors.push({ field: 'einvoice_format', message: `E-invoice format must be one of: ${EINVOICE_FORMAT_CHOICES.join(', ')}` });
    }
  }
  let debtor_account: number | null = null;
  if (input.debtor_account !== undefined && input.debtor_account !== null && input.debtor_account !== '') {
    debtor_account = Number(input.debtor_account);
    if (!Number.isInteger(debtor_account) || debtor_account < 1 || debtor_account > 999_999_999) {
      errors.push({ field: 'debtor_account', message: 'Debtor account must be a whole account number' });
    }
  }
  if (errors.length > 0) fail(errors);
  return {
    name, email, vat_id, address, street, postcode, city, country_code,
    buyer_reference, einvoice_address, debtor_account, supplier_number, registration, einvoice_format,
  };
}

/**
 * A creditor as typed into the form. The IBAN and BIC are checked in
 * `bills.ts` — where the SEPA rules live — so this only guards the shape.
 */
function validateCreditor(input: Record<string, unknown>): CreditorInput {
  const errors: FieldError[] = [];
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '' || name.length > 160) {
    errors.push({ field: 'name', message: 'Name is required (max 160 characters)' });
  }
  const { iban, bic } = bankAccountShape(input, errors);
  const note = optText(input.note, 'note', errors, 300);
  if (errors.length > 0) fail(errors);
  return { name, iban, bic, note };
}

function bankAccountShape(input: Record<string, unknown>, errors: FieldError[]): { iban: string; bic: string | null } {
  const iban = typeof input.iban === 'string' ? input.iban.trim() : '';
  if (iban === '') errors.push({ field: 'iban', message: 'IBAN is required' });
  // Long enough to allow the spacing people paste ("GIBA ATWW XXX"); the real
  // 8-or-11 check happens after normalization, in bills.ts.
  const bic = optText(input.bic, 'bic', errors, 16);
  return { iban, bic };
}

/**
 * An edit of a creditor's name and note. `iban` and `bic` may come along —
 * a form sends back what it showed — but leaving them out keeps the account;
 * a different value is refused in bills.ts, since it needs its own route.
 */
function validateCreditorUpdate(input: Record<string, unknown>): { name: string; note: string | null; iban?: string; bic?: string | null } {
  const errors: FieldError[] = [];
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '' || name.length > 160) {
    errors.push({ field: 'name', message: 'Name is required (max 160 characters)' });
  }
  const note = optText(input.note, 'note', errors, 300);
  const iban = input.iban === undefined ? undefined : typeof input.iban === 'string' ? input.iban : '';
  const bic = input.bic === undefined ? undefined : optText(input.bic, 'bic', errors, 16);
  if (errors.length > 0) fail(errors);
  return { name, note, ...(iban === undefined ? {} : { iban }), ...(bic === undefined ? {} : { bic }) };
}

function validateBankAccount(input: Record<string, unknown>): { iban: string; bic: string | null } {
  const errors: FieldError[] = [];
  const account = bankAccountShape(input, errors);
  if (errors.length > 0) fail(errors);
  return account;
}

/**
 * A bill as typed into the form.
 *
 * `amount_cents` is the GROSS amount to transfer — what the supplier's
 * invoice says is due, not a net figure this module would then have to apply
 * a VAT rate to. A bill is a payment instruction, not a tax document: the
 * module has no view on how the amount splits, and inventing one here would
 * put a tax decision in the screen least qualified to make it.
 */
function validateBill(input: Record<string, unknown>): BillInput {
  const errors: FieldError[] = [];
  const creditorId = id(input.creditor_id, 'creditor_id', errors);

  const reference = typeof input.reference === 'string' ? input.reference.trim() : '';
  if (reference === '' || reference.length > 64) {
    errors.push({ field: 'reference', message: "The supplier's invoice number is required (max 64 characters)" });
  }
  const remittance = optText(input.remittance, 'remittance', errors, MAX_REMITTANCE);

  const amountCents = Number(input.amount_cents);
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    errors.push({ field: 'amount_cents', message: 'Amount must be a positive integer amount in cents' });
  } else if (amountCents > MAX_AMOUNT_CENTS) {
    errors.push({
      field: 'amount_cents',
      message: `A single SEPA transfer cannot exceed ${sepaAmount(MAX_AMOUNT_CENTS)} EUR`,
    });
  }

  const issueDate = optDate(input.issue_date, 'issue_date', errors);
  const dueDate = optDate(input.due_date, 'due_date', errors);
  if (dueDate === null) errors.push({ field: 'due_date', message: 'A due date is required' });
  const note = optText(input.note, 'note', errors, 500);

  // A purchase order makes the bill matchable — which needs its net amount,
  // since a PO is priced net and the bill's amount is gross.
  const poNumber = optText(input.po_number, 'po_number', errors, 40);
  let netCents: number | null = null;
  if (input.net_cents !== undefined && input.net_cents !== null && input.net_cents !== '') {
    netCents = Number(input.net_cents);
    if (!Number.isInteger(netCents) || netCents < 0) errors.push({ field: 'net_cents', message: 'The net amount is whole cents, 0 or more' });
    else if (Number.isInteger(amountCents) && netCents > amountCents) errors.push({ field: 'net_cents', message: 'The net amount cannot exceed the gross amount' });
  }
  if (poNumber !== null && netCents === null) errors.push({ field: 'net_cents', message: 'A bill for a purchase order needs its net amount to be matched' });

  // Where it was read from — kept on create only (server/bill-reading.ts).
  const readFrom = optText(input.read_from, 'read_from', errors, 40);
  if (readFrom !== null && !/^(e-invoice:(cii|ubl|ebinterface)(:pdf)?|text|model:[a-z-]+)$/.test(readFrom)) errors.push({ field: 'read_from', message: 'read_from is what /api/bills/read answered' });
  const documentSha256 = optText(input.document_sha256, 'document_sha256', errors, 64);
  if (documentSha256 !== null && !/^[0-9a-f]{64}$/.test(documentSha256)) errors.push({ field: 'document_sha256', message: 'document_sha256 is a SHA-256 in hex' });

  const lines = validateBillLines(input.lines, errors);

  if (errors.length > 0) fail(errors);
  return { creditorId, reference, remittance, amountCents, issueDate, dueDate: dueDate!, note, poNumber, netCents, readFrom, documentSha256, lines };
}

const MAX_BILL_LINES = 500;

/**
 * The supplier's lines, as invoiced — optional, and only their shape is
 * checked: they are a copy of the document, so a discount line may be
 * negative and the lines need not add up to the net (an allowance on the
 * whole invoice is legal). The screen shows the difference instead.
 * Undefined keeps what an edited bill has; an array, even empty, replaces it.
 */
function validateBillLines(raw: unknown, errors: FieldError[]): BillInput['lines'] {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_BILL_LINES) {
    errors.push({ field: 'lines', message: `lines is a list of at most ${MAX_BILL_LINES}` });
    return undefined;
  }
  const out: NonNullable<BillInput['lines']> = [];
  raw.forEach((line, i) => {
    const l = (typeof line === 'object' && line !== null ? line : {}) as Record<string, unknown>;
    const at = (f: string) => `lines[${i}].${f}`;
    const description = typeof l.description === 'string' ? l.description.trim() : '';
    if (description === '' || description.length > 300) errors.push({ field: at('description'), message: 'Each line names what was invoiced (max 300 characters)' });
    const netCents = Number(l.net_cents);
    if (!Number.isInteger(netCents) || Math.abs(netCents) > MAX_AMOUNT_CENTS) errors.push({ field: at('net_cents'), message: 'The line net is whole cents' });
    const optNumber = (f: string, ok: (n: number) => boolean, message: string): number | null => {
      if (l[f] === undefined || l[f] === null || l[f] === '') return null;
      const n = Number(l[f]);
      if (!ok(n)) errors.push({ field: at(f), message });
      return n;
    };
    const quantity = optNumber('quantity', Number.isFinite, 'quantity is a number');
    const unitPriceCents = optNumber('unit_price_cents', Number.isInteger, 'unit_price_cents is whole cents');
    const vatRate = optNumber('vat_rate', (n) => Number.isFinite(n) && n >= 0 && n <= 100, 'vat_rate is 0 to 100');
    out.push({
      description,
      item_id: optText(l.item_id, at('item_id'), errors, 64),
      quantity,
      unit_code: optText(l.unit_code, at('unit_code'), errors, 10),
      unit_price_cents: unitPriceCents,
      net_cents: netCents,
      vat_rate: vatRate,
    });
  });
  return out;
}

function validateDraft(input: Record<string, unknown>): DraftInput {
  const errors: FieldError[] = [];
  const customerId = id(input.customer_id, 'customer_id', errors);

  let paymentTermsDays = 14;
  if (input.payment_terms_days !== undefined && input.payment_terms_days !== null && input.payment_terms_days !== '') {
    paymentTermsDays = Number(input.payment_terms_days);
    if (!Number.isInteger(paymentTermsDays) || paymentTermsDays < 0 || paymentTermsDays > 365) {
      errors.push({ field: 'payment_terms_days', message: 'Payment terms must be an integer between 0 and 365 days' });
    }
  }
  const note = optText(input.note, 'note', errors, 500);
  const buyerReference = optText(input.buyer_reference, 'buyer_reference', errors, 200);
  const deliveryDate = optDate(input.delivery_date, 'delivery_date', errors);
  // The service period (BG-14): both days or neither. EN 16931 would take one
  // end alone (BR-CO-19), but an invoice bills a span that has both.
  const periodStart = optDate(input.period_start, 'period_start', errors);
  const periodEnd = optDate(input.period_end, 'period_end', errors);
  if ((periodStart === null) !== (periodEnd === null)) {
    errors.push({ field: periodStart === null ? 'period_start' : 'period_end', message: 'A service period needs its first and its last day' });
  } else if (periodStart !== null && periodEnd! < periodStart) {
    errors.push({ field: 'period_end', message: 'The service period ends before it starts' });
  }
  let taxExemptionCategory: TaxExemptionCategory | null = null;
  if (input.tax_exemption_category !== undefined && input.tax_exemption_category !== null && input.tax_exemption_category !== '') {
    if ((TAX_EXEMPTION_CATEGORIES as readonly unknown[]).includes(input.tax_exemption_category)) {
      taxExemptionCategory = input.tax_exemption_category as TaxExemptionCategory;
    } else {
      errors.push({
        field: 'tax_exemption_category',
        message: `VAT exemption must be one of: ${TAX_EXEMPTION_CATEGORIES.join(', ')}`,
      });
    }
  }
  const taxExemptionReason = optText(input.tax_exemption_reason, 'tax_exemption_reason', errors, 300);

  const lines = validateLines(input.lines, errors);
  if (errors.length > 0) fail(errors);
  return { customerId, paymentTermsDays, note, lines, buyerReference, deliveryDate, periodStart, periodEnd, taxExemptionCategory, taxExemptionReason };
}

/** Line items as a draft and a credit note take them — every error into `errors`. */
function validateLines(raw: unknown, errors: FieldError[]): LineInput[] {
  const rawLines = rowsOf(raw);
  if (rawLines.length === 0) errors.push({ field: 'lines', message: 'At least one line item is required' });
  return rawLines.map((line, i) => {
    const description = typeof line.description === 'string' ? line.description.trim() : '';
    if (description === '' || description.length > 200) {
      errors.push({ field: `lines[${i}].description`, message: 'Description is required (max 200 characters)' });
    }
    let quantity = Number(line.quantity);
    if (typeof line.quantity === 'boolean' || line.quantity === '' || line.quantity === null || line.quantity === undefined ||
        Number.isNaN(quantity) || !Number.isFinite(quantity) || quantity <= 0 || quantity > 1_000_000) {
      errors.push({ field: `lines[${i}].quantity`, message: 'Quantity must be a number greater than zero' });
    } else if (!fitsQuantityDecimals(quantity)) {
      // The e-invoice states four decimals and the amount is computed from
      // them; a fifth would make the file say one quantity and charge another.
      errors.push({ field: `lines[${i}].quantity`, message: `Quantity has at most ${QUANTITY_DECIMALS} decimal places` });
    } else {
      quantity = Math.round(quantity * 10 ** QUANTITY_DECIMALS) / 10 ** QUANTITY_DECIMALS; // 0.1 + 0.2 → 0.3
    }
    const unitPriceCents = Number(line.unit_price_cents);
    if (!Number.isInteger(unitPriceCents) || unitPriceCents < 0 || unitPriceCents > 100_000_000) {
      errors.push({ field: `lines[${i}].unit_price_cents`, message: 'Unit price must be a non-negative integer amount in cents' });
    }
    const vatRate = Number(line.vat_rate);
    if (!(VAT_RATES as readonly number[]).includes(vatRate)) {
      errors.push({ field: `lines[${i}].vat_rate`, message: `VAT rate must be one of: ${VAT_RATES.join(', ')}` });
    }
    // Optional: a client that knows nothing of units bills pieces, as before.
    let unit: UnitCode = DEFAULT_UNIT;
    if (line.unit !== undefined && line.unit !== null && line.unit !== '') {
      if (isUnitCode(line.unit)) unit = line.unit;
      else errors.push({ field: `lines[${i}].unit`, message: `Unit must be one of: ${UNIT_CODES.map((c) => `${c} (${UNITS[c].name})`).join(', ')}` });
    }
    return { description, quantity, unit, unitPriceCents, vatRate };
  });
}

/**
 * A recurring template: the schedule fields plus a draft, validated exactly
 * as a draft is — all errors at once, schedule and lines together.
 */
function validateTemplate(input: Record<string, unknown>): TemplateInput {
  const errors: FieldError[] = [];
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '' || name.length > 120) errors.push({ field: 'name', message: 'Name is required (max 120 characters)' });
  const interval = input.interval as RecurringInterval;
  if (!(RECURRING_INTERVALS as readonly unknown[]).includes(interval)) {
    errors.push({ field: 'interval', message: `Interval must be one of: ${RECURRING_INTERVALS.join(', ')}` });
  }
  const startDate = optDate(input.start_date, 'start_date', errors);
  if (startDate === null && !errors.some((e) => e.field === 'start_date')) {
    errors.push({ field: 'start_date', message: 'A start date is required' });
  }
  const endDate = optDate(input.end_date, 'end_date', errors);
  if (startDate !== null && endDate !== null && endDate < startDate) {
    errors.push({ field: 'end_date', message: 'The end date cannot be before the start date' });
  }
  const active = input.active === undefined ? true : input.active === true;
  let draft: DraftInput | null = null;
  try {
    draft = validateDraft(input);
  } catch (err) {
    if (!(err instanceof DomainError)) throw err;
    errors.push(...err.details);
  }
  if (errors.length > 0 || draft === null) fail(errors);
  // Dates come from each run's period, not from the template.
  const { customerId, createdAt: _createdAt, deliveryDate: _deliveryDate, periodStart: _start, periodEnd: _end, ...rest } = draft;
  return { name, customerId, interval, startDate: startDate!, endDate, active, draft: rest };
}

export interface AppOptions {
  /** Optional transport hardening; omit it (as the tests do) to run unthrottled. */
  hardening?: HardeningConfig;
  /** READING_TIMEOUT_SECONDS: how long the person's request may wait on PS-15 reading a document (default 90). */
  readingTimeoutSeconds?: number;
  db: Database.Database;
  auth: AuthConfig;
  seller: SellerConfig;
  /**
   * Where the seller's fields come from — Settings screen, PS-11, env. The
   * server builds it so PS-11's refresh feeds the same object; omitted (tests)
   * it is built here over `seller`, with nothing managed by PS-11.
   */
  sellerSource?: SellerSource;
  /** Absolute path to the built client (dist/client). Omit to serve API only. */
  staticDir?: string;
  /** Optional Platform Services integration; defaults to a no-op (standalone). */
  platform?: PlatformHooks;
  /**
   * Whether PS-12 Banking is wired, so the payables screens can offer to send
   * a run instead of only downloading it. Passed rather than probed: a hook
   * that returns null is indistinguishable from one that failed, and the UI
   * must not offer a button that always errors.
   */
  bankingConfigured?: boolean;
  /**
   * An optional OVERRIDE for the Finanzamt remittance format, from
   * `ServerConfig`. PSA's own pattern is shipped and enforced by default; this
   * exists for a bank that is stricter.
   */
  austrianRemittance?: { TAXS: RegExp | null };
  verifyLogin?: LoginVerifier;
  /**
   * Asks PS-01 whether a signed-in session may go on (sso.ts:
   * buildSessionCheck). Null — standalone — keeps sessions until they expire
   * or are signed out.
   */
  checkSession?: SessionCheck | null;
  /**
   * The modules that may ask this one for something (PEER_CALLERS, server/peer-callers.ts). When set, it is the
   * only credential that opens the shell summary and the handoff routes — the
   * caller is another service in the same stack, not a human. Unset means all
   * of them are closed, which is the standalone default.
   */
  serviceToken?: PeerTokens;
  /**
   * The shell origins allowed to embed this module and to sign users into it
   * (SHELL_ORIGIN). Empty — the default — leaves the handoff routes unmounted
   * entirely and keeps `X-Frame-Options: DENY` in `hardening.ts`. A list, so a
   * stack can run both MOD-15 Workspace and MOD-16 Mosaic.
   */
  shellOrigins?: string[];
  /**
   * Which credentials the login form should name, served as-is from
   * GET /api/auth-mode. Defaults to this module's own — the standalone case.
   */
  loginMode?: LoginMode;
  /** MCP_ALLOWED (server/mcp.ts). Default true: the admin decides in the screen. */
  mcpAllowed?: boolean;
}

/** The route that takes a 14 MB body — matched as Express routes match (any case, optional trailing slash). */
/** The routes a supplier's document comes in on: read one, record a bill with it, add it later. */
const BILL_DOCUMENT_PATH = /^\/api\/bills(\/read|\/\d+\/documents)?\/?$/i;

export function createApp({ db, hardening, auth, seller, sellerSource, staticDir, platform = noopPlatform, bankingConfigured = false, verifyLogin = nullVerifier, checkSession = null, loginMode = LOCAL_LOGIN, serviceToken, shellOrigins = [], austrianRemittance = { TAXS: null }, mcpAllowed = true, readingTimeoutSeconds = 90 }: AppOptions): express.Express {
  const app = express();
  // Sessions are rows in this module's database, so they can be ended (auth.ts).
  const sessions = openSessions(db, auth, checkSession);
  // What the admin set on the Settings screen overrides PS-11 and the env.
  // (A suite that never renders an invoice may build the app without a seller.)
  const sellerSources = sellerSource ?? new SellerSource(seller ?? ({} as SellerConfig));
  if (db) sellerSources.setSettings(readSellerSettings(db).overrides);
  const handoff = shellOrigins.length > 0 ? createHandoff(sessions) : null;

  // Transport hardening: security headers, a default-deny CORS policy and
  // per-IP rate limits. Mounted only when a config is passed — index.ts always
  // passes one, tests do not, so suites stay unthrottled and deterministic.
  if (hardening) {
    // Behind the stack's reverse proxy every socket peer is the proxy, so the
    // forwarded chain is what per-IP limiting and audit logging must read.
    if (hardening.trustProxy > 0) app.set('trust proxy', hardening.trustProxy);
    app.use(hardeningMiddleware(hardening));
  }
  // A supplier's PDF or scan, base64: only the routes that take one take that
  // much, and only once the session gate has passed — mounted here, it let
  // anyone without a session make the server parse 14 MB. So the 1 MB parser
  // leaves those paths alone and the routes bring their own (`readsDocument`).
  const json = express.json({ limit: '1mb' });
  const readsDocument = express.json({ limit: '14mb' });
  /**
   * REQUEST_TIMEOUT_MS (hardening.ts, 30 s) closes an idle socket, and while
   * a model reads the document the person's socket IS idle: a scan, or a
   * model on the company's own server loading from disk, would end as a
   * dropped connection with the answer still coming. Only this route waits
   * longer, and only as long as READING_TIMEOUT_SECONDS allows.
   */
  const waitsOnReading = (req: Request, _res: Response, next: NextFunction) => {
    const limit = hardening?.requestTimeoutMs ?? 0;
    if (limit > 0) req.socket.setTimeout?.(Math.max(limit, readingTimeoutSeconds * 1000 + 30_000));
    next();
  };
  app.use((req, res, next) => (BILL_DOCUMENT_PATH.test(req.path) ? next() : json(req, res, next)));

  // ── Public routes ────────────────────────────────────────────────────
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Readiness for a deployment healthcheck: the database is reachable and the
  // schema is in place. Liveness (the process answers at all) is /api/health.
  app.get('/api/ready', (_req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.json({ ready: true });
    } catch {
      res.status(503).json({ ready: false });
    }
  });

  // Which credentials this deployment accepts, read by the login form before
  // anyone is signed in — hence public. With SSO configured, PS-01 validates
  // logins and this module's own admin credentials are rejected, so a form
  // advertising them would send people at a password that cannot work. The org
  // slug is deployment configuration, not a secret.
  app.get('/api/auth-mode', (_req, res) => {
    res.json({ ...loginMode, defaultCredentials: usesDefaultCredentials(auth) });
  });

  app.post('/api/login', async (req, res) => {
    const { username, password, otp } = body(req);
    // SSO seam: when IDENTITY_URL is set, PS-01 validates the credentials;
    // otherwise the local admin credentials do. Either way the module mints
    // its own session below, so the rest of the request path is unchanged.
    const viaSso = await verifyLogin(username, password, otp, deviceOf(req));
    // An unreachable PS-01 is not a wrong password. Saying 401 here would tell
    // the user to check credentials that were never checked, and would let a
    // broken identity deployment look like a wave of bad logins; 503 says what
    // actually happened, to the user and to whatever is monitoring this.
    if (viaSso !== null && !viaSso.ok && viaSso.reason === 'unavailable') {
      res.status(503).json({ error: 'Identity service unavailable' });
      return;
    }
    // The account has a second factor: the form shows the code field on
    // `is required` and says the code was wrong on `is invalid`. Same answer
    // shape as PS-01's, so a form reads one contract whichever it talks to.
    if (viaSso !== null && !viaSso.ok && typeof viaSso.reason === 'string' && viaSso.reason.startsWith('otp_')) {
      res.status(401).json(secondFactorAnswer(viaSso));
      return;
    }
    // Who signed in: the PS-01 identity when SSO validated it, the local admin
    // otherwise. It rides in the session token and ends up on every audit
    // entry and history row the session writes.
    const actor =
      viaSso === null
        ? checkCredentials(auth, username, password)
          ? auth.username
          : null
        : viaSso.ok
          ? viaSso.actor
          : null;
    if (actor === null) {
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }
    // The level rides in the session next to the actor: the local admin manages,
    // a PS-01 identity gets what its module permissions grant.
    const access = viaSso !== null && viaSso.ok ? viaSso.access : 'manage';
    res.setHeader('Set-Cookie', sessionCookie(auth, sessions.create(actor, access, viaSso?.ok ? { kind: 'token', token: viaSso.identityToken } : null)));
    res.json({ ok: true, username: actor, access, ...(viaSso?.ok && viaSso.recoveryCodes ? { recovery_codes: viaSso.recoveryCodes } : {}) });
  });

  // ── Machine-to-machine ───────────────────────────────────────────────
  // Authenticated with the platform machine token, NOT a staff session: the
  // caller is another service in the same stack. With no token configured
  // every route below is closed, which is the standalone default.
  function requireServiceToken(req: Request, scope: PeerScope): void {
    if (!peerMay(serviceToken, req.headers['x-service-token'], scope)) {
      throw new DomainError(401, 'Service token required');
    }
  }

  // What this module looks like on a shell's board (shared/summary.ts).
  // What waits for one person here — for a shell's badge and "Waiting for
  // you" page (server/inbox.ts, shared/summary.ts). The stack token only.
  // Subject access for the operator's token alone, never for a session (subject-export.ts).
  mountSubjectExport(app, { db, tokens: serviceToken, rules: subjectRules(), secret: auth.secret, audit: async (e) => platform.mcpEvent?.(e) });

  app.use(['/api/summary', '/api/inbox'], inReadersLanguage);

  app.get('/api/inbox', inboxHandler(serviceToken, INBOX_MODULE, (person, level) => collectInbox(db, person, level)));

  app.get('/api/summary', (req, res, next) => {
  // Only ours when a machine token is actually presented.
    //
    // MOD-11 already serves a session-guarded /api/summary of its own, and this
    // route is mounted above the session gate, so without the fallthrough it
    // would shadow that endpoint and answer 401 to the module's own frontend.
    // Rather than give one module a different path from the other fourteen —
    // the contract is worth more than the collision is expensive — this route
    // claims only the requests that are unambiguously the shell's.
    if (req.headers['x-service-token'] === undefined) {
      next();
      return;
    }
        requireServiceToken(req, 'read');
    res.json(moduleSummary(db, parseSummaryContext(req.query as Record<string, unknown>)));
  });

  // ── Shell handoff ────────────────────────────────────────────────────
  // Mounted only when the operator named a shell in SHELL_ORIGIN, so a
  // standalone module has no such surface at all. See handoff.ts for why the
  // destination is signed into the ticket rather than passed alongside it.
  if (handoff) {
    app.post('/api/session/handoff', (req, res) => {
      requireServiceToken(req, 'session');
      const { actor, path, access } = body(req);
      const level = requestedAccess(access);
      if (typeof actor !== 'string' || actor.trim() === '') throw new DomainError(422, 'actor is required');
      const target = path === undefined ? '/' : path;
      if (!isRedeemPath(target)) throw new DomainError(422, 'path must be module-relative');
      if (level === null) throw new DomainError(422, 'access must be view, edit or manage');
      res.json(handoff.issue(actor.trim(), target, Date.now(), level));
    });

    app.post('/api/session/issue', (req, res) => {
      requireServiceToken(req, 'session');
      const { actor, access } = body(req);
      const level = requestedAccess(access);
      if (typeof actor !== 'string' || actor.trim() === '') throw new DomainError(422, 'actor is required');
      if (level === null) throw new DomainError(422, 'access must be view, edit or manage');
      res.json(handoff.issueSession(actor.trim(), Date.now(), level));
    });

    // The browser lands here from an iframe `src`. Deliberately NOT under
    // /api: it is a navigation, and it must stay outside the session gate
    // below — it is how a session is obtained in the first place.
    app.get('/session/handoff', (req, res) => {
      const result = handoff.redeem(req.query.ticket);
      if (!result.ok) {
        // One status for all three verdicts. Which of "never issued",
        // "already used" and "expired" a ticket hit is not something an
        // unauthenticated caller gets to probe for.
        res.status(401).type('text/plain').send('Handoff ticket is not valid');
        return;
      }
      res.setHeader('Set-Cookie', result.cookie);
      res.redirect(302, result.location);
    });

    // The shell signs the person out here too (handoff.ts: signOutResponse).
    app.get('/session/logout', (req, res) => {
      const out = signOutResponse(req.headers['sec-fetch-site'], clearedCookie(), () => revokeCookie(sessions, req.headers.cookie, 'shell sign-out'));
      res.status(out.status).set(out.headers).send(out.body);
    });
  }

  // ── Everything below requires a valid session ────────────────────────
  // Writes from pages of another origin are refused there (auth.ts:
  // crossSiteWrite); the shells and the operator's CORS allow-list are the
  // exceptions.
  app.use('/api', requireAuth(sessions, { allowedOrigins: [...shellOrigins, ...(hardening?.corsOrigins ?? [])] }));
  // Sign out everywhere; who is signed in, and ending their sessions (manage).
  app.use('/api', sessionRoutes(sessions));
  // Who changed what, for every write below (server/change-log.ts).
  mountChangeLog(app, { db, actorOf: (res) => actorOf(res, auth), readOnly: ['POST /api/bills/read', 'POST /api/bills/incoming/:id/read', 'POST /api/settings/bill-mailbox/test'] });
  // AI assistants over MCP (server/mcp.ts): /mcp brings its own key check, the
  // screen routes under /api/mcp sit behind the gate above.
  mountMcp(app, { db, sessions, cookieName: COOKIE_NAME, policy: accessPolicy, tools: MCP_TOOLS, server: MCP_SERVER, allowed: mcpAllowed, check: checkSession, audit: (e) => platform.mcpEvent?.(e) });

  app.post('/api/logout', (_req, res) => {
    endSession(sessions, res);
    res.json({ ok: true });
  });

  app.get('/api/me', (_req, res) => {
    res.json({ username: actorOf(res, auth), access: accessOf(res) });
  });

  // ── Customers ────────────────────────────────────────────────────────
  app.get('/api/customers', (req, res) => {
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const customers = db
      .prepare(
        `SELECT c.*, COUNT(i.id) AS invoice_count
         FROM customers c LEFT JOIN invoices i ON i.customer_id = c.id
         ${search ? 'WHERE c.name LIKE @s ESCAPE \'\\\' OR c.email LIKE @s ESCAPE \'\\\' OR c.vat_id LIKE @s ESCAPE \'\\\'' : ''}
         GROUP BY c.id ORDER BY c.name`,
      )
      .all(search ? { s: likeTerm(search) } : {});
    res.json({ customers });
  });

  app.post('/api/customers', (req, res) => {
    const values = validateCustomer(body(req));
    const info = db
      .prepare(
        `INSERT INTO customers (${CUSTOMER_COLUMNS.join(', ')}, created_at)
         VALUES (${CUSTOMER_COLUMNS.map((c) => `@${c}`).join(', ')}, @created_at)`,
      )
      .run({ ...values, created_at: nowIso() });
    const id = Number(info.lastInsertRowid);
    const customer = getCustomer(db, id);
    // Best-effort and off the request path, as in MOD-13: what PS-11 does not
    // answer now is linked later (server/party-backfill.ts).
    void platform
      .resolveParty({
        name: customer.name,
        email: customer.email,
        vatId: customer.vat_id,
        addressLines: (customer.address ?? '').split('\n').filter((l) => l.trim() !== ''),
        source: MODULE_ID,
        externalId: String(id),
      })
      .then((partyId) => {
        if (partyId !== null) db.prepare('UPDATE customers SET party_id = ? WHERE id = ? AND party_id IS NULL').run(partyId, id);
      })
      .catch(() => {
        /* resolveParty logs its own failures; an unlinked customer is valid */
      });
    res.status(201).json(customer);
  });

  app.get('/api/customers/:id', (req, res) => {
    res.json(getCustomer(db, Number(req.params.id)));
  });

  app.put('/api/customers/:id', (req, res) => {
    getCustomer(db, Number(req.params.id));
    const values = validateCustomer(body(req));
    db.prepare(`UPDATE customers SET ${CUSTOMER_COLUMNS.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({
      ...values,
      id: req.params.id,
    });
    res.json(db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id));
  });

  app.delete('/api/customers/:id', (req, res) => {
    getCustomer(db, Number(req.params.id));
    const used = db
      .prepare('SELECT COUNT(*) AS n FROM invoices WHERE customer_id = ?')
      .get(req.params.id) as { n: number };
    if (used.n > 0) {
      throw new DomainError(409, 'Customer has invoices and cannot be deleted');
    }
    if (db.prepare('SELECT 1 FROM recurring_invoices WHERE customer_id = ?').get(req.params.id)) {
      throw new DomainError(409, 'Customer has recurring invoices and cannot be deleted — delete those first');
    }
    db.prepare('DELETE FROM customers WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  app.get('/api/customers/:id/ledger', (req, res) => {
    res.json(customerLedger(db, Number(req.params.id)));
  });

  // ── Invoices ─────────────────────────────────────────────────────────
  app.get('/api/invoices', (req, res) => {
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : undefined;
    if (rawStatus && !(STATUSES as readonly string[]).includes(rawStatus)) {
      fail([{ field: 'status', message: `status must be one of: ${STATUSES.join(', ')}` }]);
    }
    const { page, errors } = readPage(req.query);
    if (errors.length > 0) fail(errors);
    const { rows, total } = listInvoicesPage(
      db,
      {
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        status: rawStatus as InvoiceStatus | undefined,
        overdueOnly: req.query.overdue === '1' || req.query.overdue === 'true',
      },
      page,
    );
    res.json({ invoices: rows, total, ...page, today: todayIso() });
  });

  // The rates the SELLER's country charges. validateDraft accepts every rate
  // the schema stores; this narrows it per installation, so a script, an
  // offer import or an old client cannot put 19 % on an Austrian invoice — an
  // e-invoice would then state German VAT, and the BMD export would refuse the
  // period. Unknown country (nothing configured yet): every stored rate.
  const assertSellerRates = (rates: number[], fieldOf: (index: number) => string): void => {
    const country = sellerParty(seller).country;
    if (!country) return;
    const allowed = vatRatesFor(country);
    const errors = rates.flatMap((rate, i) =>
      allowed.includes(rate)
        ? []
        : [{ field: fieldOf(i), message: `${rate} % is not a VAT rate in ${country} — use one of: ${allowed.join(', ')}` }],
    );
    if (errors.length > 0) fail(errors);
  };

  app.post('/api/invoices', (req, res) => {
    const draft = validateDraft(body(req));
    assertSellerRates(draft.lines.map((l) => l.vatRate), (i) => `lines[${i}].vat_rate`);
    const invoiceId = createDraft(db, draft);
    res.status(201).json(invoiceDetail(db, invoiceId));
  });

  // ── Bill an accepted offer ───────────────────────────────────────────
  // The one action that closes the quote-to-invoice gap. It fetches the offer
  // as a neutral document transfer (shared/transfer.ts), resolves the customer
  // through PS-11 when configured, and produces a DRAFT — the operator still
  // reviews and finalizes, so nothing is issued behind their back.
  //
  // Idempotent on the offer number: a retry returns the invoice the first call
  // produced, with 200 instead of 201, so a double click cannot double-bill.
  app.post('/api/invoices/import-offer', async (req, res) => {
    const reference = body(req).offer_number;
    if (typeof reference !== 'string' || reference.trim() === '') {
      fail([{ field: 'offer_number', message: 'offer_number is required' }]);
    }
    const offerNumber = (reference as string).trim();

    let transfer: unknown;
    try {
      transfer = await platform.fetchOffer(offerNumber);
    } catch (err) {
      if (err instanceof OfferFetchError) throw new DomainError(err.status === 404 ? 404 : 502, err.message);
      throw err;
    }
    if (transfer === null) {
      throw new DomainError(
        501,
        'No offer source is configured — set OFFERS_URL to bill offers from MOD-13',
      );
    }

    // PS-11 is the identity authority when it is wired; without it the import
    // falls back to matching against this module's own customers table.
    const party = (transfer as DocumentTransfer).customer;
    const partyId =
      party && typeof party === 'object'
        ? await platform.resolveParty({
            name: party.name,
            email: party.email,
            vatId: party.vat_id,
            addressLines: party.address_lines ?? [],
            source: party.source ?? MODULE_ID,
            externalId: party.external_id ?? offerNumber,
          })
        : null;

    const result = importTransfer(db, transfer, { partyId, actor: actorOf(res, auth) });
    // Register this module's own customer id against the master party, so PS-11
    // records that both modules refer to it. The resolve above matched on the
    // EXPORTER's reference, which is what made them converge in the first place.
    if (partyId !== null) await platform.linkParty(partyId, result.customerId);
    const detail = invoiceDetail(db, result.invoiceId);
    await sendSourceReports(db, platform);
    if (!result.replayed) {
      await platform.offerBilled({
        offerNumber,
        invoiceId: result.invoiceId,
        customerName: detail.customer_name,
        totalFormatted: fmtEur(detail.gross_cents),
        actor: actorOf(res, auth),
      });
    }
    res.status(result.replayed ? 200 : 201).json({ ...detail, imported: !result.replayed });
  });

  // ── Bill a delivery note (MOD-17) ────────────────────────────────────
  // The same hand-over as an offer, for an order delivered in parts: each
  // delivery note becomes its own DRAFT for exactly what was delivered.
  // Idempotent on the delivery note number; MOD-17 is told it was billed, and
  // when that invoice is gone again (server/source-reports.ts).
  app.post('/api/invoices/import-delivery-note', async (req, res) => {
    const raw = body(req).delivery_note_number;
    if (typeof raw !== 'string' || raw.trim() === '') {
      fail([{ field: 'delivery_note_number', message: 'delivery_note_number is required' }]);
    }
    const number = (raw as string).trim();
    let transfer: unknown;
    try {
      transfer = (await platform.fetchDeliveryNote?.(number)) ?? null;
    } catch (err) {
      if (err instanceof OfferFetchError) throw new DomainError(err.status === 404 ? 404 : 502, err.message);
      throw err;
    }
    if (transfer === null) {
      throw new DomainError(501, 'No order source is configured — set ORDERS_URL to bill delivery notes from MOD-17');
    }
    const party = (transfer as DocumentTransfer).customer;
    const partyId =
      party && typeof party === 'object'
        ? await platform.resolveParty({
            name: party.name,
            email: party.email,
            vatId: party.vat_id,
            addressLines: party.address_lines ?? [],
            source: party.source ?? MODULE_ID,
            externalId: party.external_id ?? number,
          })
        : null;
    let result: ImportResult;
    try {
      result = importTransfer(db, transfer, { partyId, kind: 'delivery', actor: actorOf(res, auth) });
    } finally {
      // Also when it is refused because the whole offer is billed: MOD-17 is told that.
      await sendSourceReports(db, platform);
    }
    if (partyId !== null) await platform.linkParty(partyId, result.customerId);
    res.status(result.replayed ? 200 : 201).json({ ...invoiceDetail(db, result.invoiceId), imported: !result.replayed });
  });

  app.get('/api/invoices/:id', async (req, res) => {
    // A PS-08 payment that settled since the last poll shows as paid here,
    // not a minute later. Best-effort: an outage only means it is not yet.
    await reconcileInvoice(db, platform, Number(req.params.id));
    res.json(invoiceDetail(db, Number(req.params.id)));
  });

  // Drafts waiting for a PS-10 number. A second finalize of the same draft (a
  // double-click) would draw a second number and then be refused — a gap — and
  // an edit or delete meanwhile would make the first one refused after its
  // draw. Both are turned away before they can cost a number. In-process is
  // enough: one module instance owns its SQLite file.
  const finalizing = new Set<number>();
  const assertNotFinalizing = (id: number) => {
    if (finalizing.has(id)) throw new DomainError(409, 'This draft is being sent — try again in a moment');
  };

  app.put('/api/invoices/:id', (req, res) => {
    assertNotFinalizing(Number(req.params.id));
    const draft = validateDraft(body(req));
    assertSellerRates(draft.lines.map((l) => l.vatRate), (i) => `lines[${i}].vat_rate`);
    updateDraft(db, Number(req.params.id), draft);
    res.json(invoiceDetail(db, Number(req.params.id)));
  });

  app.delete('/api/invoices/:id', (req, res) => {
    assertNotFinalizing(Number(req.params.id));
    deleteDraft(db, Number(req.params.id), actorOf(res, auth));
    void sendSourceReports(db, platform);
    res.json({ ok: true });
  });

  app.post('/api/invoices/:id/finalize', async (req, res) => {
    const errors: FieldError[] = [];
    const issueDate = optDate(body(req).issue_date, 'issue_date', errors) ?? todayIso();
    if (errors.length > 0) fail(errors);
    // Every path to an issued invoice passes here — a draft from an imported
    // offer included — so the seller's rates are checked once more at issue.
    const id = Number(req.params.id);
    assertNotFinalizing(id);
    // Every refusal happens before a number is drawn, so a refusal costs none:
    // status, lines and quantities first, then the seller's rates and the
    // customer's e-invoice format against what is about to be frozen.
    assertFinalizable(db, id);
    const pending = invoiceDetail(db, id);
    assertSellerRates(pending.lines.map((l) => l.vat_rate), (i) => `lines[${i}].vat_rate`);
    assertIssueDate(db, issueDate, body(req).confirm_backdated === true);
    assertIssuable(db, pending.id, seller, issueDate);
    // When PS-10 Number is configured, source the invoice number from it
    // (authoritative, gapless); otherwise the local per-year counter assigns it.
    finalizing.add(id);
    let numberOverride: string | null;
    try {
      // created_at with the id: after a restore the same id can be another draft.
      const draw = { date: issueDate, key: `invoice:${id}:${pending.created_at}`, usedThrough: highestNumberOf(db, Number(issueDate.slice(0, 4))) };
      numberOverride = await platform.nextInvoiceNumber(draw);
      // A number drawn for this draft earlier, and given locally since (PS-10
      // was unwired in between): draw another one rather than refuse for good.
      if (numberOverride !== null && numberTaken(db, numberOverride)) {
        numberOverride = await platform.nextInvoiceNumber({ ...draw, key: `${draw.key}:instead-of:${numberOverride}` });
      }
    } finally {
      finalizing.delete(id);
    }
    // Checked again (inside finalizeInvoice) after the wait; nothing above can
    // have changed the draft meanwhile, so this only fires on a real conflict.
    finalizeInvoice(db, id, issueDate, numberOverride ?? undefined, (invoiceId) =>
      freezeParties(db, invoiceId, seller),
    );
    const detail = invoiceDetail(db, Number(req.params.id));

    // Fan the freshly-issued invoice out to the Platform Services (tell the
    // customer, archive what it receives, record the audit event). Best-effort
    // and a no-op when nothing is configured, so mod-04 still works standalone.
    const customer = getCustomer(db, detail.customer_id);
    const number = detail.number ?? `draft-${detail.id}`;
    // Was `res.locals.username`, which nothing ever set — so every issued
    // invoice reached PS-07 as the literal "admin".
    const actor = actorOf(res, auth);
    try {
      await platform.invoiceIssued({
        number,
        customerEmail: customer.email,
        customerName: detail.customer_name,
        totalFormatted: fmtEur(detail.gross_cents),
        actor,
      });
    } catch (err) {
      // A platform side-effect must never fail the invoice itself.
      console.warn('[mod-04] platform.invoiceIssued failed:', err);
    }
    // What the customer receives, stored and sent to the archive (PS-06); what
    // it does not take now is sent again (server/document-archive.ts).
    await archiveInvoice(db, platform, seller, detail.id, actor);

    res.json(detail);
  });

  app.post('/api/invoices/:id/cancel', async (req, res) => {
    const errors: FieldError[] = [];
    const reason = optText(body(req).reason, 'reason', errors, 300);
    if (!reason) errors.push({ field: 'reason', message: 'A cancellation reason is required' });
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    cancelInvoice(db, Number(req.params.id), reason!, undefined, actor);
    void sendSourceReports(db, platform);
    const detail = invoiceDetail(db, Number(req.params.id));
    try {
      await platform.invoiceCancelled?.({ number: detail.number!, reason: reason!, actor });
    } catch (err) {
      // A platform side-effect must never fail the cancellation itself.
      console.warn('[mod-04] platform.invoiceCancelled failed:', err);
    }
    await archiveInvoice(db, platform, seller, detail.id, actor);
    res.json(detail);
  });

  // ── Partial credit notes (server/credit-notes.ts) ────────────────────
  // Issued at once and never changed; each line is validated like a draft's.
  app.post('/api/invoices/:id/credit-notes', async (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const reason = optText(input.reason, 'reason', errors, 300)?.trim() ?? null;
    if (!reason) errors.push({ field: 'reason', message: 'A credit note states why — a reason is required' });
    const issueDate = optDate(input.issue_date, 'issue_date', errors);
    const lines = validateLines(input.lines, errors);
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    const note = issueCreditNote(db, Number(req.params.id), { issueDate, reason: reason!, lines }, actor);
    try {
      await platform.creditNoteIssued?.({
        number: note.number,
        invoiceNumber: note.invoice_number,
        totalFormatted: fmtEur(note.gross_cents),
        reason: note.reason,
        actor,
      });
    } catch (err) {
      // A platform side-effect must never fail the credit note itself.
      console.warn('[mod-04] platform.creditNoteIssued failed:', err);
    }
    await archiveInvoice(db, platform, seller, Number(req.params.id), actor);
    res.status(201).json(note);
  });

  app.get('/api/invoices/:id/credit-notes/:noteId/pdf', (req, res) => {
    const noteId = Number(req.params.noteId);
    if (!Number.isInteger(noteId) || noteId <= 0) throw new DomainError(404, 'Credit note not found');
    sendIssued(res, storeDocument(db, Number(req.params.id), seller, 'pdf', { creditNoteId: noteId }, actorOf(res, auth)), 'inline');
  });

  app.post('/api/invoices/:id/payments', async (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const date = optDate(input.date, 'date', errors) ?? todayIso();
    const amountCents = Number(input.amount_cents);
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      errors.push({ field: 'amount_cents', message: 'Amount must be a positive integer amount in cents' });
    }
    const note = optText(input.note, 'note', errors, 200);
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    recordPayment(db, Number(req.params.id), { date, amountCents, note, actor });
    const detail = invoiceDetail(db, Number(req.params.id));
    try {
      await platform.paymentRecorded?.({ invoiceNumber: detail.number!, date, totalFormatted: fmtEur(amountCents), actor });
    } catch (err) {
      // A platform side-effect must never fail the payment itself.
      console.warn('[mod-04] platform.paymentRecorded failed:', err);
    }
    res.status(201).json(detail);
  });

  // Take a payment back: it was recorded wrongly, or the money went back. The
  // payment stays; the reversal beside it names the reason and the person.
  app.post('/api/invoices/:id/payments/:paymentId/reversals', async (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const date = optDate(input.date, 'date', errors) ?? todayIso();
    if (!PAYMENT_REVERSAL_KINDS.some((k) => k === input.kind)) {
      errors.push({ field: 'kind', message: 'Say what happened: correction (recorded wrongly) or returned (the money went back)' });
    }
    const amountCents = input.amount_cents === undefined || input.amount_cents === null ? null : Number(input.amount_cents);
    if (amountCents !== null && (!Number.isInteger(amountCents) || amountCents <= 0)) {
      errors.push({ field: 'amount_cents', message: 'Amount must be a positive integer amount in cents' });
    }
    const reason = optText(input.reason, 'reason', errors, 300)?.trim() ?? null;
    if (!reason) errors.push({ field: 'reason', message: 'A reason is required' });
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    const kind = input.kind as PaymentReversalKind;
    const reversalId = reversePayment(db, Number(req.params.id), Number(req.params.paymentId), { kind, date, amountCents, reason: reason!, actor });
    const detail = invoiceDetail(db, Number(req.params.id));
    const taken = detail.payments.flatMap((p) => p.reversals).find((r) => r.id === reversalId)!;
    try {
      await platform.paymentReversed?.({ invoiceNumber: detail.number!, date, totalFormatted: fmtEur(taken.amount_cents), kind, reason: reason!, actor });
    } catch (err) {
      // A platform side-effect must never fail the reversal itself.
      console.warn('[mod-04] platform.paymentReversed failed:', err);
    }
    res.status(201).json(detail);
  });

  // ── Incoming payments from the bank ────────────────────────────────
  //
  // A CONVENIENCE, not a requirement. Recording a payment by hand above works
  // in every deployment and always will; this removes the typing where a bank
  // connection exists. 501 without one, and the UI hides the screen — see
  // `banking_configured`.
  //
  // Nothing here records anything. `/suggestions` proposes and `/apply` writes
  // what a human confirmed, deliberately as two calls: the bank is certain
  // about the money and never about which invoice it settles.
  app.get('/api/receivables/suggestions', async (req, res) => {
    const errors: FieldError[] = [];
    const from = optDate(req.query.from, 'from', errors);
    const to = optDate(req.query.to, 'to', errors);
    if (errors.length > 0) fail(errors);

    // `optDate` answers null for "absent", which is not the same as undefined
    // to an exactOptionalPropertyTypes build.
    const bookings = await platform.fetchBankBookings({
      ...(from === undefined || from === null ? {} : { from }),
      ...(to === undefined || to === null ? {} : { to }),
    });
    if (bookings === null) {
      res.status(501).json({
        error:
          'No bank connection is configured (BANKING_URL is unset) — record incoming payments on the invoice itself',
      });
      return;
    }

    const result = suggest(db, bookings);
    res.json({
      proposals: result.proposals,
      unmatched: result.unmatched,
      // What the operator still has to place by hand, which is the number that
      // actually says whether this is working.
      unmatched_count: result.unmatched.filter(
        (u) =>
          u.why === 'no_candidate' ||
          u.why === 'ambiguous' ||
          u.why === 'amount_unreadable' ||
          u.why === 'foreign_currency' ||
          u.why === 'collective' ||
          // Money that went back: the payment it undoes has to be taken back.
          u.why === 'reversal',
      ).length,
    });
  });

  app.post('/api/receivables/apply', (req, res) => {
    const input = body(req);
    const raw = Array.isArray(input.applications) ? input.applications : null;
    if (raw === null || raw.length === 0) {
      fail([{ field: 'applications', message: 'Name at least one proposal to record' }]);
      return;
    }
    if (raw.length > 200) {
      fail([{ field: 'applications', message: 'At most 200 payments at a time' }]);
      return;
    }

    const errors: FieldError[] = [];
    const applications = raw.map((entry, index) => {
      const item = (entry ?? {}) as Record<string, unknown>;
      const bookingKey = typeof item.booking_key === 'string' ? item.booking_key.trim() : '';
      if (bookingKey === '') errors.push({ field: `applications[${index}].booking_key`, message: 'is required' });
      const invoiceId = Number(item.invoice_id);
      if (!Number.isInteger(invoiceId) || invoiceId <= 0) {
        errors.push({ field: `applications[${index}].invoice_id`, message: 'must be an invoice id' });
      }
      const amountCents = Number(item.amount_cents);
      if (!Number.isInteger(amountCents) || amountCents <= 0) {
        errors.push({ field: `applications[${index}].amount_cents`, message: 'must be a positive amount in cents' });
      }
      const bookingCents = Number(item.booking_amount_cents);
      if (!Number.isInteger(bookingCents) || bookingCents <= 0) {
        errors.push({ field: `applications[${index}].booking_amount_cents`, message: 'must be the amount of the booking in cents' });
      }
      return {
        bookingKey,
        bookingCents,
        invoiceId,
        amountCents,
        date: optDate(item.date, `applications[${index}].date`, errors) ?? todayIso(),
        note: optText(item.note, `applications[${index}].note`, errors, 200),
        actor: actorOf(res, auth),
      };
    });
    if (errors.length > 0) fail(errors);

    res.json({ outcomes: applyReceivables(db, applications) });
  });

  // Collect payment for an invoice's open balance via PS-08 Payments
  // (server/online-payments.ts). Booked now when PS-08 settles synchronously,
  // otherwise followed up by the poll and on the next read. 501 when Payments
  // is unset.
  app.post('/api/invoices/:id/pay', async (req, res) => {
    const result = await startOnlinePayment(db, platform, Number(req.params.id), actorOf(res, auth));
    if (result === null) {
      res.status(501).json({ error: 'Payments are not configured (set PAYMENTS_URL)' });
      return;
    }
    res.json(result);
  });

  app.get('/api/invoices/:id/online-payments', async (req, res) => {
    const id = Number(req.params.id);
    invoiceDetail(db, id); // 404 for an unknown invoice
    await reconcileInvoice(db, platform, id);
    res.json({ configured: platform.paymentsConfigured === true, online_payments: onlinePaymentsOf(db, id) });
  });

  // An issued invoice is the file as it went out, stored at its first delivery
  // like every e-invoice format. What was paid since, or that it was cancelled,
  // is another statement and has another address: `?view=account`, drawn anew
  // every time and never stored. A draft has nothing to keep yet.
  app.get('/api/invoices/:id/pdf', (req, res) => {
    const invoice = invoiceDetail(db, Number(req.params.id));
    const view = req.query.view;
    if (view !== undefined && view !== 'account') fail([{ field: 'view', message: 'view must be account' }]);
    if (invoice.status !== 'draft' && view === undefined) {
      sendIssued(res, storeDocument(db, invoice.id, seller, 'pdf', documentOf(req.query), actorOf(res, auth)), 'inline');
      return;
    }
    // An issued invoice prints the parties as they were frozen at issue.
    const parties = pdfParties(invoiceParties(db, invoice.id, seller));
    const pdf = renderInvoicePdf(invoice, parties.customer, parties.seller);
    const filename = invoice.number === null ? `draft-${invoice.id}.pdf` : `${invoice.number}_account.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.send(pdf);
  });

  // ── E-invoices: XRechnung and ZUGFeRD ─────────────────────────────────
  // Both are EN 16931 in CII syntax, from one model (shared/einvoice.ts) of
  // the invoice as issued (server/einvoice-data.ts). A file is only produced
  // when it would validate: otherwise 422, naming every missing field with
  // its business term, so the operator fixes the master data rather than
  // learning about it from the recipient's rejection.
  // ?document=cancellation for the cancellation, ?credit_note=<id> for a
  // partial credit note — each its own type-381 document.
  const documentOf = (query: Request['query']): EInvoiceDocument => {
    if (query.credit_note !== undefined) {
      const creditNoteId = Number(query.credit_note);
      if (!Number.isInteger(creditNoteId) || creditNoteId <= 0) {
        fail([{ field: 'credit_note', message: 'credit_note must be a positive integer id' }]);
      }
      return { creditNoteId };
    }
    const raw = query.document;
    if (raw === undefined || raw === 'invoice') return 'invoice';
    if (raw === 'cancellation') return 'cancellation';
    fail([{ field: 'document', message: 'document must be invoice or cancellation' }]);
  };

  // Whether every issued document has its copy in PS-06.
  app.get('/api/archive', (_req, res) => {
    res.json(archiveStatus(db, platform));
  });

  // What the seller side is missing for e-invoicing, independent of any
  // invoice — the settings banner reads this.
  app.get('/api/einvoice-config', (_req, res) => {
    res.json(sellerReadiness());
  });

  // For a draft: what each format would refuse if it were sent now, so the
  // missing fields are filled in while that is still possible.
  app.get('/api/invoices/:id/einvoice', (req, res) => {
    const id = Number(req.params.id);
    const detail = invoiceDetail(db, id);
    const format = getCustomer(db, detail.customer_id).einvoice_format ?? null;
    if (detail.status === 'draft') {
      res.json({
        available: false,
        reason: 'Drafts have no number — send the invoice first',
        parties_frozen: false,
        format,
        problems: eInvoiceReadiness(db, id, seller),
      });
      return;
    }
    res.json({
      available: true,
      format,
      parties_frozen: detail.parties_frozen,
      cancellation: detail.status === 'cancelled',
      problems: eInvoiceReadiness(db, id, seller),
      issued: issuedDocumentsOf(db, id),
    });
  });

  // Each download goes through storeDocument: the first one renders and stores
  // the file, every later one serves exactly those bytes
  // (server/issued-documents.ts). The ETag is the stored SHA-256. Storing
  // records a delivery rather than changing anything — the bytes are what any
  // download at that moment would get — so a download stays a read (`view`).
  const sendIssued = (res: Response, file: IssuedDocument, disposition: 'inline' | 'attachment' = 'attachment'): void => {
    res.setHeader('Content-Type', file.content_type);
    res.setHeader('Content-Disposition', `${disposition}; filename="${file.filename}"`);
    res.setHeader('ETag', `"${file.sha256}"`);
    res.send(file.content);
  };
  const download = (format: EInvoiceFormat) => (req: Request, res: Response) => {
    sendIssued(res, storeDocument(db, Number(req.params.id), seller, format, documentOf(req.query), actorOf(res, auth)));
  };

  app.get('/api/invoices/:id/xrechnung.xml', download('xrechnung'));
  // ebInterface 6.1 — the Austrian format, for e-rechnung.gv.at and Austrian
  // recipients (shared/ebinterface.ts). Same model, same 422-before-wrong rule.
  app.get('/api/invoices/:id/ebinterface.xml', download('ebinterface'));
  app.get('/api/invoices/:id/zugferd.pdf', download('zugferd'));

  // ── Bookkeeping exports: DATEV and BMD ──────────────────────────────
  // The issued invoices of a period as a booking batch for the tax adviser
  // (server/accounting-export.ts). Settings first: account numbers belong to
  // the adviser's chart of accounts, and the export refuses rather than guess.
  app.get('/api/accounting-settings', (_req, res) => {
    res.json({
      settings: readSettings(db),
      suggested: DATEV_SUGGESTED,
      revenue_keys: REVENUE_KEYS,
      revenue_labels: REVENUE_LABELS,
      ...settingsStamp(db),
    });
  });

  app.put('/api/accounting-settings', async (req, res) => {
    const actor = actorOf(res, auth);
    const { settings, changed } = writeSettings(db, body(req), actor);
    if (changed.length > 0) await platform.settingsChanged?.({ actor, section: 'accounting', fields: changed });
    res.json({ settings, ...settingsStamp(db) });
  });

  // ── Dunning (server/dunning.ts) ──────────────────────────────────────
  // Where each overdue invoice stands is derived on every read; a notice that
  // went out is stored, append-only. Issuing one is ordinary work (`edit`); a
  // run over every due invoice and the settings are `manage` (server/access.ts).
  const announce = async (notice: DunningNotice, actor: string): Promise<void> => {
    const invoice = getInvoice(db, notice.invoice_id);
    const customer = getCustomer(db, invoice.customer_id);
    await platform.dunningNoticeIssued?.({
      invoiceNumber: invoice.number ?? '',
      levelName: notice.level_name,
      customerEmail: customer.email,
      customerName: customer.name,
      claimedFormatted: fmtEur(claimedCents(notice)),
      text: notice.text,
      actor,
    });
  };

  app.get('/api/dunning', (_req, res) => {
    res.json({ rows: dunningOverview(db), settings: readDunningSettings(db) });
  });

  app.post('/api/invoices/:id/dunning-notices', async (req, res) => {
    const actor = actorOf(res, auth);
    const notice = issueDunningNotice(db, Number(req.params.id), actor, seller);
    await announce(notice, actor);
    res.status(201).json(notice);
  });

  // Every invoice whose next notice is due, at once. One that can no longer be
  // reminded — paid, or reminded by somebody else, while the notices before it
  // were being sent — does not stop the others, and is named with the reason.
  app.post('/api/dunning/run', async (_req, res) => {
    const actor = actorOf(res, auth);
    const issued: DunningNotice[] = [];
    const skipped: DunningRunSkip[] = [];
    for (const row of dunningOverview(db).filter((r) => r.due_now)) {
      try {
        const notice = issueDunningNotice(db, row.invoice_id, actor, seller);
        issued.push(notice);
        await announce(notice, actor);
      } catch (err) {
        if (!(err instanceof DomainError)) throw err;
        skipped.push({ invoice_id: row.invoice_id, number: row.number, reason: err.message });
      }
    }
    res.json({ issued, skipped });
  });

  app.get('/api/dunning-notices/:id/pdf', (req, res) => {
    const notice = getDunningNotice(db, Number(req.params.id));
    const pdf = renderDunningLetter(db, notice, seller);
    const invoice = getInvoice(db, notice.invoice_id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${invoice.number}_mahnung_${notice.level}.pdf"`);
    res.send(pdf);
  });

  app.get('/api/dunning-settings', (_req, res) => {
    res.json({ settings: readDunningSettings(db), ...dunningSettingsMeta(db) });
  });

  app.put('/api/dunning-settings', async (req, res) => {
    const actor = actorOf(res, auth);
    const settings = validateDunningSettings(body(req));
    writeDunningSettings(db, settings, actor);
    await platform.settingsChanged?.({ actor, section: 'dunning', fields: ['levels', 'min_days_between', 'interest_rate_percent'] });
    res.json({ settings, ...dunningSettingsMeta(db) });
  });

  // ── Recurring invoices (server/recurring.ts) ─────────────────────────
  // A template only ever produces DRAFTS, at most one per period; a person
  // still checks and sends each. Generating one template is ordinary work;
  // a run over every template is `manage` (server/access.ts).
  const assertTemplateRates = (input: TemplateInput) =>
    assertSellerRates(input.draft.lines.map((l) => l.vatRate), (i) => `lines[${i}].vat_rate`);

  app.get('/api/recurring', (_req, res) => {
    res.json({ templates: listTemplates(db), today: todayIso() });
  });

  app.post('/api/recurring', (req, res) => {
    const input = validateTemplate(body(req));
    assertTemplateRates(input);
    const templateId = createTemplate(db, input, actorOf(res, auth));
    res.status(201).json(getTemplate(db, templateId));
  });

  app.put('/api/recurring/:id', (req, res) => {
    const input = validateTemplate(body(req));
    assertTemplateRates(input);
    updateTemplate(db, Number(req.params.id), input);
    res.json(getTemplate(db, Number(req.params.id)));
  });

  app.delete('/api/recurring/:id', (req, res) => {
    deleteTemplate(db, Number(req.params.id));
    res.json({ ok: true });
  });

  app.post('/api/recurring/:id/generate', (req, res) => {
    const created = generateDrafts(db, Number(req.params.id), actorOf(res, auth));
    res.json({ created, template: getTemplate(db, Number(req.params.id)) });
  });

  app.post('/api/recurring/run', (_req, res) => {
    res.json({ created: generateAll(db, actorOf(res, auth)) });
  });

  // ── Settings: the seller, as the admin maintains it ──────────────────
  // server/seller-settings.ts holds the precedence (Settings > PS-11 > env)
  // and the validation. Issued invoices are unaffected by a change here:
  // they carry the seller frozen at issue.
  // What e-invoicing still needs from the seller: a probe invoice with one
  // taxed line, so whatever is left is about the seller only.
  const sellerReadiness = () => {
    const party = sellerParty(seller);
    const probe: EInvoiceModel = {
      type_code: '380', number: 'PROBE', issue_date: todayIso(), due_date: todayIso(), delivery_date: todayIso(), period: null,
      payment_terms_days: 14, buyer_reference: 'PROBE', note: null, preceding: null, exemption: null, seller: party,
      buyer: { name: 'PROBE', address: null, street: 'x', postcode: '1', city: 'x', country: 'DE', vat_id: null, email: 'probe@example.com', einvoice_address: null },
      lines: [{ position: 1, description: 'x', quantity: 1, unit_price_cents: 100, vat_rate: party.country === 'AT' ? 20 : 19 }],
      line_rounding: LINE_ROUNDING,
    };
    return {
      seller: party,
      problems: {
        xrechnung: eInvoiceProblems(probe, 'xrechnung'),
        zugferd: eInvoiceProblems(probe, 'zugferd'),
        ebinterface: ebInterfaceProblems(probe),
      },
    };
  };

  const sellerSettingsResponse = () => {
    const stored = readSellerSettings(db);
    return {
      fields: sellerSources.describe(),
      platform_managed: sellerSources.platformManaged,
      updated_at: stored.updated_at,
      updated_by: stored.updated_by,
      ...sellerReadiness(),
    };
  };

  app.get('/api/settings/seller', (_req, res) => {
    res.json(sellerSettingsResponse());
  });

  app.put('/api/settings/seller', async (req, res) => {
    const actor = actorOf(res, auth);
    const { overrides, changed } = writeSellerSettings(db, body(req), {
      platformManaged: sellerSources.platformManaged,
      actor,
    });
    sellerSources.setSettings(overrides);
    if (changed.length > 0) await platform.settingsChanged?.({ actor, section: 'seller', fields: changed });
    res.json(sellerSettingsResponse());
  });

  const exportRange = (query: Request['query']): { from: string; to: string } => {
    const errors: FieldError[] = [];
    const from = optDate(query.from, 'from', errors);
    const to = optDate(query.to, 'to', errors);
    if (from === null && errors.length === 0) errors.push({ field: 'from', message: 'from (YYYY-MM-DD) is required' });
    if (to === null && errors.length === 0) errors.push({ field: 'to', message: 'to (YYYY-MM-DD) is required' });
    if (errors.length > 0) fail(errors);
    return { from: from!, to: to! };
  };

  app.get('/api/exports/datev.csv', (req, res) => {
    const file = datevExport(db, exportRange(req.query), {
      payments: req.query.payments === '1' || req.query.payments === 'true',
      exportedBy: actorOf(res, auth),
    });
    res.setHeader('Content-Type', 'text/csv; charset=windows-1252');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.setHeader('X-Booking-Count', String(file.bookings));
    res.send(file.content);
  });

  app.get('/api/exports/bmd.csv', (req, res) => {
    const file = bmdExport(db, exportRange(req.query));
    res.setHeader('Content-Type', 'text/csv; charset=windows-1252');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.setHeader('X-Booking-Count', String(file.bookings));
    res.send(file.content);
  });

  // ── Payables: bills, and the bank file that pays them ────────────────
  // The mirror of everything above: invoices are money coming in, bills are
  // money going out. `server/bills.ts` holds the rules, `shared/sepa.ts` the
  // pain.001 file. Nothing here talks to a bank — the operator uploads the
  // file in their own online banking.

  // What the payment screens must know before offering to build a file: who
  // the debtor is, and whether this installation's own IBAN is usable at all.
  app.get('/api/payment-config', (_req, res) => {
    res.json(paymentConfig(seller, false, bankingConfigured));
  });

  app.get('/api/creditors', (req, res) => {
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    res.json({ creditors: listCreditors(db, search || undefined) });
  });

  app.post('/api/creditors', async (req, res) => {
    const actor = actorOf(res, auth);
    const creditorId = createCreditor(db, validateCreditor(body(req)), actor);
    await platform.creditorChanged?.({ actor, creditorId, action: 'created', fields: ['name', 'iban', 'bic'] });
    res.status(201).json(creditorDetail(db, creditorId));
  });

  app.get('/api/creditors/:id', (req, res) => {
    res.json(creditorDetail(db, Number(req.params.id)));
  });

  app.get('/api/creditors/:id/history', (req, res) => {
    res.json({ history: creditorHistory(db, Number(req.params.id)) });
  });

  // Name and note only — the account has its own route below.
  app.put('/api/creditors/:id', async (req, res) => {
    const actor = actorOf(res, auth);
    const creditorId = Number(req.params.id);
    const fields = updateCreditor(db, creditorId, validateCreditorUpdate(body(req)), actor);
    if (fields.length > 0) await platform.creditorChanged?.({ actor, creditorId, action: 'changed', fields });
    res.json(creditorDetail(db, creditorId));
  });

  // Where the money goes: `manage` only (server/access.ts), recorded, and
  // held out of payment runs until a second person confirms it.
  app.put('/api/creditors/:id/bank-account', async (req, res) => {
    const actor = actorOf(res, auth);
    const creditorId = Number(req.params.id);
    const fields = changeCreditorBankAccount(db, creditorId, validateBankAccount(body(req)), actor);
    if (fields.length > 0) await platform.creditorChanged?.({ actor, creditorId, action: 'bank_account_changed', fields });
    res.json(creditorDetail(db, creditorId));
  });

  app.post('/api/creditors/:id/bank-account/confirm', async (req, res) => {
    const actor = actorOf(res, auth);
    const creditorId = Number(req.params.id);
    confirmCreditorBankAccount(db, creditorId, actor);
    await platform.creditorChanged?.({ actor, creditorId, action: 'bank_account_confirmed', fields: ['iban'] });
    res.json(creditorDetail(db, creditorId));
  });

  app.delete('/api/creditors/:id', async (req, res) => {
    const actor = actorOf(res, auth);
    const creditorId = Number(req.params.id);
    deleteCreditor(db, creditorId, actor);
    await platform.creditorChanged?.({ actor, creditorId, action: 'deleted', fields: ['name'] });
    res.json({ ok: true });
  });

  app.get('/api/bills', (req, res) => {
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : undefined;
    if (rawStatus && !(BILL_STATUSES as readonly string[]).includes(rawStatus)) {
      fail([{ field: 'status', message: `status must be one of: ${BILL_STATUSES.join(', ')}` }]);
    }
    const { page, errors } = readPage(req.query);
    if (errors.length > 0) fail(errors);
    const today = todayIso();
    const { rows, total } = listBillsPage(
      db,
      {
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        status: rawStatus as BillStatus | undefined,
        overdueOnly: req.query.overdue === '1' || req.query.overdue === 'true',
      },
      page,
      today,
    );
    res.json({ bills: rows, total, ...page, totals: payablesSummary(db, today), today });
  });

  // `document` is the invoice as it arrived; it is kept with the bill
  // (server/bill-documents.ts), or neither is saved. `incoming_id` names one
  // that came by mail instead: the bill takes it over, and it is done.
  app.post('/api/bills', readsDocument, async (req, res) => {
    const input = validateBill(body(req));
    const { document: raw, incoming_id: incoming = null } = body(req);
    if (incoming !== null && (typeof incoming !== 'number' || !Number.isInteger(incoming))) fail([{ field: 'incoming_id', message: 'incoming_id is an incoming document' }]);
    if (incoming !== null && raw) fail([{ field: 'document', message: 'The incoming document is the original of this bill' }]);
    const uploaded = raw === undefined || raw === null ? null : readIncomingDocument(raw, input.documentSha256 ?? null);
    const actor = actorOf(res, auth);
    const billId = db.transaction(() => {
      const document = incoming === null ? uploaded : documentToBill(db, incoming as number, input.documentSha256 ?? null);
      const id = createBill(db, { ...input, documentSha256: document?.sha256 ?? input.documentSha256 });
      if (document && incoming !== null) billIncoming(db, incoming as number, id, document, actor);
      else if (document) addBillDocument(db, id, document, actor);
      return id;
    })();
    await checkBill(db, platform, billId, actor);
    res.status(201).json(getBill(db, billId));
  });

  // The original of a bill typed by hand, or one from before originals were kept.
  app.post('/api/bills/:id/documents', readsDocument, (req, res) => {
    const bill = getBill(db, Number(req.params.id));
    addBillDocument(db, bill.id, readIncomingDocument(body(req)), actorOf(res, auth));
    res.status(201).json(getBill(db, bill.id));
  });

  // Never inline: a supplier's XML or text opened in this origin is not ours to trust.
  const sendOriginal = (res: Response, file: { filename: string; contentType: string; sha256: string; content: Buffer }): void => {
    const ascii = file.filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('ETag', `"${file.sha256}"`);
    res.send(file.content);
  };

  app.get('/api/bills/:id/documents/:documentId', (req, res) => {
    const file = billDocument(db, Number(req.params.id), Number(req.params.documentId));
    sendOriginal(res, { ...file, contentType: file.content_type });
  });

  // Read a supplier invoice into a proposal for the bill form (PS-15 reads,
  // server/bill-reading.ts proposes). Saves nothing: the person checks and
  // saves, and the bill keeps where it was read from.
  const readBill = async (document: { content_base64: string; content_type?: string | undefined; filename?: string | undefined }) => {
    if (!platform.readingConfigured || !platform.readInvoice) {
      throw new DomainError(501, 'No document reading is configured — set READING_URL to read bills from their documents');
    }
    if (document.content_base64 === '') fail([{ field: 'content_base64', message: 'The document is required' }]);
    const settings = readReadingSettings(db);
    const own = (v: string | undefined) => (v && v.trim() !== '' ? [v] : []);
    let extraction;
    try {
      extraction = await platform.readInvoice({
        ...document,
        // Our own name, VAT ID and IBAN are on every invoice we receive — as the buyer's.
        own: { names: own(seller?.name), vat_ids: own(seller?.vatId), ibans: own(seller?.iban?.replace(/\s+/g, '')) },
        ...readingRequest(settings.model),
      });
    } catch (err) {
      if (err instanceof OfferFetchError) throw new DomainError([413, 415, 422].includes(err.status) ? err.status : 502, err.message);
      throw err;
    }
    return { extraction, proposal: proposeBill(db, extraction) };
  };

  app.post('/api/bills/read', readsDocument, waitsOnReading, async (req, res) => {
    const b = body(req);
    res.json(
      await readBill({
        content_base64: typeof b.content_base64 === 'string' ? b.content_base64 : '',
        content_type: typeof b.content_type === 'string' ? b.content_type : undefined,
        filename: typeof b.filename === 'string' ? b.filename.slice(0, 200) : undefined,
      }),
    );
  });

  // ── Supplier invoices that came in by mail (server/bill-mailbox.ts) ────
  // They wait here for a person; `POST /api/bills` with `incoming_id` makes a
  // bill of one. The sender's name goes no further than the list.
  const mailbox = createBillMailboxPoller(db, platform);
  app.locals.billMailbox = mailbox;

  app.get('/api/bills/incoming', (req, res) => {
    const state = typeof req.query.state === 'string' && req.query.state !== '' ? req.query.state : null;
    const { page, errors } = readPage(req.query);
    if (state !== null && !isIncomingState(state)) errors.push({ field: 'state', message: `state must be one of: ${INCOMING_STATES.join(', ')}` });
    if (errors.length > 0) fail(errors);
    const { enabled, retention_days } = readMailboxSettings(db);
    const { rows, total } = listIncoming(db, state as (typeof INCOMING_STATES)[number] | null, page, retention_days);
    res.json({ documents: rows, total, ...page, counts: incomingCounts(db), mailbox: { enabled: enabled && platform.mailbox !== undefined, last_poll: mailbox.lastPoll() } });
  });

  // What came without a file that can be an invoice, and why.
  app.get('/api/bills/incoming-mails', (req, res) => {
    const { page, errors } = readPage(req.query);
    if (errors.length > 0) fail(errors);
    const { rows, total } = listEmptyMails(db, page);
    res.json({ mails: rows, total, ...page });
  });

  app.get('/api/bills/incoming/:id/file', (req, res) => {
    sendOriginal(res, incomingFile(db, Number(req.params.id)));
  });

  // Read when a person opens it, never on arrival: it may cost a model call.
  app.post('/api/bills/incoming/:id/read', waitsOnReading, async (req, res) => {
    const file = incomingFile(db, Number(req.params.id));
    res.json(await readBill({ content_base64: file.content.toString('base64'), content_type: file.contentType, filename: file.filename }));
  });

  app.post('/api/bills/incoming/:id/set-aside', (req, res) => {
    const errors: FieldError[] = [];
    const reason = optText(body(req).reason, 'reason', errors, 300)?.trim();
    if (!reason) errors.push({ field: 'reason', message: 'Say why it is not entered' });
    if (errors.length > 0) fail(errors);
    const id = Number(req.params.id);
    setIncomingAside(db, id, reason!, actorOf(res, auth));
    res.json(getIncoming(db, id, readMailboxSettings(db).retention_days));
  });

  app.post('/api/bills/incoming/:id/reopen', (req, res) => {
    const id = Number(req.params.id);
    reopenIncoming(db, id, actorOf(res, auth));
    res.json(getIncoming(db, id, readMailboxSettings(db).retention_days));
  });

  app.get('/api/settings/bill-mailbox', async (_req, res) => {
    res.json(await mailbox.status());
  });

  app.put('/api/settings/bill-mailbox', async (req, res) => {
    writeMailboxSettings(db, body(req), actorOf(res, auth));
    res.json(await mailbox.status());
  });

  app.post('/api/settings/bill-mailbox/test', async (_req, res) => {
    if (!platform.mailbox) throw new DomainError(501, 'The mailbox needs PS-05 — set INTEGRATION_URL and PLATFORM_SERVICE_TOKEN');
    const { connection_id } = readMailboxSettings(db);
    if (connection_id === null) throw new DomainError(409, 'Choose the mailbox to read first');
    try {
      res.json(await platform.mailbox.probe(connection_id));
    } catch (err) {
      throw new DomainError(502, `The mailbox could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  app.post('/api/settings/bill-mailbox/poll', async (req, res) => {
    // The socket is idle while the mailbox is read; REQUEST_TIMEOUT_MS would close it.
    if (hardening && hardening.requestTimeoutMs > 0) req.socket.setTimeout?.(Math.max(hardening.requestTimeoutMs, MAIL_READ_TIMEOUT_MS));
    res.json(await mailbox.poll());
  });

  app.get('/api/settings/bill-reading', (_req, res) => {
    res.json({ ...readReadingSettings(db), available: Boolean(platform.readingConfigured) });
  });

  app.put('/api/settings/bill-reading', (req, res) => {
    writeReadingSettings(db, validateReadingSettings(body(req)), actorOf(res, auth));
    res.json({ ...readReadingSettings(db), available: Boolean(platform.readingConfigured) });
  });

  app.get('/api/bills/:id', (req, res) => {
    res.json(getBill(db, Number(req.params.id)));
  });

  app.put('/api/bills/:id', async (req, res) => {
    updateBill(db, Number(req.params.id), validateBill(body(req)));
    // An edit changes what is invoiced: ask again, so an earlier release no longer covers it.
    await checkBill(db, platform, Number(req.params.id), actorOf(res, auth));
    res.json(getBill(db, Number(req.params.id)));
  });

  // Ask MOD-06 again — after goods arrived, or once it is reachable.
  app.post('/api/bills/:id/check-match', async (req, res) => {
    const bill = getBill(db, Number(req.params.id));
    if (!bill.po_number) throw new DomainError(409, 'This bill names no purchase order');
    if (!platform.procurementConfigured) throw new DomainError(501, 'No procurement is configured — set PROCUREMENT_URL to match bills against purchase orders');
    await checkBill(db, platform, bill.id, actorOf(res, auth));
    res.json(getBill(db, bill.id));
  });

  // A manager pays a held bill anyway, and says why — kept with the verdict it overrides.
  app.post('/api/bills/:id/release-match', async (req, res) => {
    const errors: FieldError[] = [];
    const reason = optText(body(req).reason, 'reason', errors, 300);
    if (!reason) errors.push({ field: 'reason', message: 'A release says why' });
    if (errors.length > 0) fail(errors);
    const actor = actorOf(res, auth);
    releaseMatch(db, Number(req.params.id), reason!, actor);
    const bill = getBill(db, Number(req.params.id));
    await platform.matchReleased?.({ actor, billId: bill.id, poNumber: bill.po_number ?? '', reason: reason! });
    res.json(bill);
  });

  app.delete('/api/bills/:id', (req, res) => {
    deleteBill(db, Number(req.params.id));
    res.json({ ok: true });
  });

  app.post('/api/bills/:id/cancel', (req, res) => {
    cancelBill(db, Number(req.params.id));
    res.json(getBill(db, Number(req.params.id)));
  });

  // Settled outside a payment run — cash, card, standing order, or a transfer
  // typed straight into the bank. A scheduled bill is refused (409): its run
  // is the record of how it is being paid.
  app.post('/api/bills/:id/mark-paid', async (req, res) => {
    markBillPaid(db, Number(req.params.id));
    await reportExpensePayments(db, platform, actorOf(res, auth));
    res.json(getBill(db, Number(req.params.id)));
  });

  // ── Expense claims from MOD-11 (server/expense-claims.ts) ────────────
  // An approved claim to be paid by transfer becomes a bill to the employee,
  // once; MOD-11 hears when it is handed over and when it is paid.
  app.get('/api/expense-claims', async (_req, res) => {
    res.json(await expenseClaimsOverview(db, platform, actorOf(res, auth)));
  });

  app.post('/api/bills/import-expense-claim', async (req, res) => {
    const raw = body(req).claim_number;
    if (typeof raw !== 'string' || !/^SP-\d{4}-\d{4,}$/.test(raw.trim())) {
      fail([{ field: 'claim_number', message: 'claim_number is the claim\'s number, e.g. SP-2026-0001' }]);
    }
    const actor = actorOf(res, auth);
    const { bill, created } = await importExpenseClaim(db, platform, raw.trim(), actor);
    res.status(created ? 201 : 200).json(bill);
  });

  app.get('/api/payment-runs', (_req, res) => {
    res.json({ runs: listPaymentRuns(db), config: paymentConfig(seller, false, bankingConfigured) });
  });

  app.post('/api/payment-runs', async (req, res) => {
    const input = body(req);
    const errors: FieldError[] = [];
    const rawIds = Array.isArray(input.bill_ids) ? input.bill_ids : [];
    if (rawIds.length === 0) errors.push({ field: 'bill_ids', message: 'Select at least one bill to pay' });
    const billIds = rawIds.map((raw, i) => id(raw, `bill_ids[${i}]`, errors));
    const executionDate = optDate(input.execution_date, 'execution_date', errors);

    // TAXS marks every payment in the run as a Finanzamtszahlung. There is no
    // CPPP here: a Postbarzahlung is addressed to BAWAG PSK's collection
    // account with the real recipient in UltmtCdtr, which a bill from a
    // creditor cannot express. PS-12 checks for one on the way to the bank.
    const rawPurpose = typeof input.category_purpose === 'string' ? input.category_purpose.trim() : '';
    if (rawPurpose !== '' && rawPurpose !== 'TAXS') {
      errors.push({
        field: 'category_purpose',
        message: 'must be "TAXS" (Finanzamtszahlung); a Postbarzahlung cannot be built from a bill',
      });
    }
    if (errors.length > 0) fail(errors);
    const categoryPurpose = rawPurpose === '' ? undefined : ('TAXS' as const);

    // The last word before money leaves: ask MOD-06 about every bill that
    // names a PO and has no release, then let the run refuse what is held.
    const matchRequired = Boolean(platform.procurementConfigured);
    if (matchRequired) {
      for (const billId of new Set(billIds)) {
        const match = getBill(db, billId).match;
        if (match.state !== 'not_linked' && match.state !== 'released') await checkBill(db, platform, billId, actorOf(res, auth));
      }
    }

    const runId = createPaymentRun(db, seller, {
      matchRequired,
      billIds,
      executionDate: executionDate ?? undefined,
      createdBy: actorOf(res, auth),
      structuredRemittance: input.structured_remittance === true,
      ...(categoryPurpose === undefined
        ? {}
        : { categoryPurpose, remittancePattern: austrianRemittance[categoryPurpose] }),
    });
    const detail = paymentRunDetail(db, runId);
    await platform.paymentRunEvent({
      event: 'created',
      runId,
      messageId: detail.message_id,
      count: detail.item_count,
      totalFormatted: fmtEur(detail.total_cents),
      executionDate: detail.execution_date,
      actor: actorOf(res, auth),
    });
    res.status(201).json(detail);
  });

  app.get('/api/payment-runs/:id', (req, res) => {
    res.json({ ...paymentRunDetail(db, Number(req.params.id)), banking_configured: bankingConfigured });
  });

  // THE FILE. Rebuilt from the run's frozen snapshot, so downloading it twice
  // yields the same bytes twice — a bank rejects a second file carrying a
  // MsgId it has already seen, and an operator who downloads again must get
  // the file they already uploaded, not a new one.
  app.get('/api/payment-runs/:id/sepa.xml', (req, res) => {
    const detail = paymentRunDetail(db, Number(req.params.id));
    const xml = paymentRunXml(db, Number(req.params.id));
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${paymentRunFilename(detail.message_id)}"`);
    res.send(xml);
  });

  /**
   * Hand the run to the bank over EBICS, when PS-12 is wired.
   *
   * The download never goes away and this route never replaces it: a bank
   * connection is optional, and the file is the fallback for every
   * installation that does not have one.
   *
   * The bytes sent are `paymentRunXml` — the same function the download
   * serves, rebuilt from the same frozen snapshot. So "what did I send?" and
   * "what can I download?" cannot diverge, and an operator can hand the bank
   * the identical file by hand if something goes wrong at the transport.
   */
  // Runs whose submission this process is waiting on right now.
  const sending = new Set<number>();
  const noBankConnection = () =>
    new DomainError(409, 'No bank connection is configured (BANKING_URL is unset) — download the file and upload it in online banking');
  const runEventOf = (run: PaymentRunDetail): PaymentRunEventInfo['event'] =>
    run.status === 'rejected'
      ? 'rejected'
      : run.bank_status === 'partial'
        ? 'partly_rejected'
        : run.bank_status === 'unknown'
          ? 'outcome_unknown'
          : 'submitted';
  const auditRun = (event: PaymentRunEventInfo['event'], runId: number, res: Response) => {
    const run = paymentRunDetail(db, runId);
    return platform.paymentRunEvent({
      event,
      runId,
      messageId: run.message_id,
      count: run.item_count,
      totalFormatted: fmtEur(run.total_cents),
      executionDate: run.execution_date,
      actor: actorOf(res, auth),
    });
  };
  app.post('/api/payment-runs/:id/submit', async (req, res) => {
    const runId = Number(req.params.id);
    // Without a connection there is nothing to begin.
    if (!bankingConfigured) throw noBankConnection();
    // Refuse locally first: a run that must not be sent should not reach the
    // service that would sign it. This also marks the run as handed over
    // BEFORE anything leaves, so it can be neither discarded nor sent twice
    // while the bank is still answering.
    beginSubmission(db, runId);
    sending.add(runId);

    const detail = paymentRunDetail(db, runId);
    try {
      const result = await platform.submitPaymentRun({
        messageId: detail.message_id,
        xml: paymentRunXml(db, runId),
        actor: actorOf(res, auth),
      });
      if (result === null) {
        cancelSubmission(db, runId);
        throw noBankConnection();
      }
      recordBankSubmission(db, runId, result);
    } catch (err) {
      if (err instanceof DomainError) throw err;
      if (err instanceof PaymentNotSentError) {
        cancelSubmission(db, runId);
        throw new DomainError(502, `${msg('The file was not sent')}: ${err.message}`);
      }
      // Nobody knows whether the bank has the file. The run stays handed over,
      // its bills stay scheduled, and the screen says so and offers to ask
      // again — an error alone read as "not sent", and the next click paid
      // everything twice.
      console.error(`[mod-04] payment run ${detail.message_id}: no answer from the bank service, outcome unknown:`, err);
    } finally {
      sending.delete(runId);
    }

    const updated = paymentRunDetail(db, runId);
    await auditRun(runEventOf(updated), runId, res);
    res.json(updated);
  });

  /**
   * Re-read the bank's word on a run that was already sent.
   *
   * Cheap and safe to call whenever the screen opens: it asks PS-12 and folds
   * the answer in, so a run that the bank later refused stops looking sent.
   */
  app.post('/api/payment-runs/:id/refresh', async (req, res) => {
    const runId = Number(req.params.id);
    const before = paymentRunDetail(db, runId);
    if (sending.has(runId)) {
      res.json(before);
      return;
    }
    if (before.banking_order_id === null && before.bank_status === null) {
      throw new DomainError(409, 'This payment run was never sent to a bank');
    }
    if (!bankingConfigured) throw noBankConnection();

    // No order id: the answer to the submission was lost. PS-12 knows by the
    // file's own MsgId whether it ever got it.
    const result =
      before.banking_order_id === null
        ? await platform.findBankOrder(before.message_id)
        : await platform.bankOrderStatus(before.banking_order_id);
    if (result === null) throw noBankConnection();
    if (result === undefined) cancelSubmission(db, runId);
    else recordBankSubmission(db, runId, result);
    // The bank may have paid an employee's claim, or sent its payment back.
    await reportExpensePayments(db, platform, actorOf(res, auth));

    const updated = paymentRunDetail(db, runId);
    if (updated.bank_status !== before.bank_status && ['partial', 'rejected'].includes(updated.bank_status ?? '')) {
      await auditRun(runEventOf(updated), runId, res);
    }
    res.json(updated);
  });

  /** A person checked with the bank: a file with an unknown outcome never arrived there. */
  app.post('/api/payment-runs/:id/release', async (req, res) => {
    const runId = Number(req.params.id);
    if (sending.has(runId)) throw new DomainError(409, 'This payment run is being sent to the bank right now');
    releaseUnsentRun(db, runId);
    await auditRun('released', runId, res);
    res.json(paymentRunDetail(db, runId));
  });

  app.post('/api/payment-runs/:id/mark-executed', async (req, res) => {
    markRunExecuted(db, Number(req.params.id));
    // Employees' expense claims in the run are paid now: MOD-11 hears it.
    await reportExpensePayments(db, platform, actorOf(res, auth));
    const detail = paymentRunDetail(db, Number(req.params.id));
    await platform.paymentRunEvent({
      event: 'executed',
      runId: detail.id,
      messageId: detail.message_id,
      count: detail.item_count,
      totalFormatted: fmtEur(detail.total_cents),
      executionDate: detail.execution_date,
      actor: actorOf(res, auth),
    });
    res.json(detail);
  });

  app.post('/api/payment-runs/:id/discard', async (req, res) => {
    discardRun(db, Number(req.params.id));
    const detail = paymentRunDetail(db, Number(req.params.id));
    await platform.paymentRunEvent({
      event: 'discarded',
      runId: detail.id,
      messageId: detail.message_id,
      count: detail.item_count,
      totalFormatted: fmtEur(detail.total_cents),
      executionDate: detail.execution_date,
      actor: actorOf(res, auth),
    });
    res.json(detail);
  });

  // ── Static client (production build) ─────────────────────────────────
  if (staticDir) {
    app.use(
      express.static(staticDir, {
        // The service worker and the page that loads it are checked on every
        // visit, so a new deployment reaches an installed app on its next start.
        setHeaders(res, file) {
          if (file.endsWith('sw.js') || file.endsWith('index.html') || file.endsWith('.webmanifest')) res.setHeader('Cache-Control', 'no-cache');
        },
      }),
    );
    app.use((req, res, next) => {
      if (req.method === 'GET' && !req.path.startsWith('/api')) {
        res.sendFile('index.html', { root: staticDir });
        return;
      }
      next();
    });
  }

  // ── Error mapping ────────────────────────────────────────────────────
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof DomainError) {
      res.status(err.status).json({ error: err.message, details: err.details });
      return;
    }
    const refused = requestError(err);
    if (refused) {
      res.status(refused.status).json(refused.body);
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
