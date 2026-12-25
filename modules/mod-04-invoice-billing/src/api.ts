import type { AccessLevel } from './access';
import type {
  BillMailboxPoll,
  BillMailboxStatus,
  BillProposal,
  BillReadingSettings,
  BillRow,
  Creditor,
  CreditorHistoryEntry,
  CreditorRow,
  Customer,
  FieldError,
  IncomingBillDocument,
  IncomingMail,
  IncomingState,
  InvoiceDetail,
  InvoiceRow,
  Ledger,
  PaymentConfig,
  PaymentRunDetail,
  PaymentReversalKind,
  PaymentRunRow,
  ReceivableOutcome,
  ReceivableSuggestions,
} from '../shared/types';
import type { EInvoiceProblem, SellerParty } from '../shared/einvoice';
import type { EInvoiceFormat } from '../shared/ebinterface';
import type { UnitCode } from '../shared/units';
import type { DunningNotice, DunningRow, DunningRunSkip, DunningSettings, OnlinePaymentRow } from '../shared/types';
import type { CreditNote, EInvoiceFormatChoice, RecurringInterval, RecurringTemplate, TaxExemptionCategory } from '../shared/types';
import { t } from './i18n';
import { saidAbout } from './server-texts';

/** What the recurring-template form sends: the schedule plus a draft's fields. */
export interface RecurringPayload {
  name: string;
  customer_id: number;
  interval: RecurringInterval;
  start_date: string;
  end_date: string | null;
  active: boolean;
  payment_terms_days: number;
  note: string | null;
  buyer_reference: string | null;
  tax_exemption_category: TaxExemptionCategory | '' | null;
  tax_exemption_reason: string | null;
  lines: { description: string; quantity: number; unit?: UnitCode; unit_price_cents: number; vat_rate: number }[];
}

interface GeneratedDraft {
  template_id: number;
  period_start: string;
  period_end: string;
  invoice_id: number;
}

export class ApiError extends Error {
  status: number;
  details: FieldError[];

  constructor(status: number, message: string, details: FieldError[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
    ...init,
  });
  if (!res.ok) {
    let message = t('Request failed ({status})', { status: res.status });
    let details: FieldError[] = [];
    try {
      const body = (await res.json()) as { error?: string; details?: FieldError[] };
      if (body.error) message = saidAbout(body.error);
      if (body.details) details = body.details.map((d) => ({ ...d, message: saidAbout(d.message) }));
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message, details);
  }
  return (await res.json()) as T;
}

function post(values?: Record<string, unknown>): RequestInit & { method: string } {
  return { method: 'POST', body: JSON.stringify(values ?? {}) };
}

export interface CustomerRow extends Customer {
  invoice_count: number;
}

/**
 * What the server says about signing in: with single sign-on the credentials
 * belong to PS-01 Identity, without it to this module's own admin account.
 */
/** `defaultCredentials`: the shipped admin login still works here — a development install. */
export type AuthMode = ({ sso: false } | { sso: true; org: string }) & { defaultCredentials: boolean };

export const api = {
  /**
   * What arrived on the bank account, matched against what is open.
   *
   * Throws `ApiError` with status 501 when no bank connection is configured —
   * which is not a failure but the standalone posture: incoming payments are
   * recorded on the invoice itself, as they always were.
   */
  receivableSuggestions: (range: { from?: string; to?: string } = {}) => {
    const query = new URLSearchParams();
    if (range.from) query.set('from', range.from);
    if (range.to) query.set('to', range.to);
    const suffix = query.toString();
    return request<ReceivableSuggestions>(`/api/receivables/suggestions${suffix === '' ? '' : `?${suffix}`}`);
  },
  /** Record what a human confirmed. Each application is independent. */
  applyReceivables: (
    applications: { booking_key: string; booking_amount_cents: number; invoice_id: number; amount_cents: number; date?: string; note?: string }[],
  ) => request<{ outcomes: ReceivableOutcome[] }>('/api/receivables/apply', post({ applications })),
  login: (username: string, password: string, otp?: string) =>
    request<{ ok: true; recovery_codes?: string[] }>('/api/login', post({ username, password, ...(otp ? { otp } : {}) })),
  logout: () => request<{ ok: true }>('/api/logout', { method: 'POST' }),
  /** Which credentials this deployment accepts — readable before signing in. */
  authMode: () => request<AuthMode>('/api/auth-mode'),
  me: () => request<{ username: string; access: AccessLevel }>('/api/me'),

  customers: (search?: string) =>
    request<{ customers: CustomerRow[] }>(
      `/api/customers${search ? `?search=${encodeURIComponent(search)}` : ''}`,
    ),
  createCustomer: (values: Record<string, unknown>) =>
    request<Customer>('/api/customers', post(values)),
  updateCustomer: (id: number, values: Record<string, unknown>) =>
    request<Customer>(`/api/customers/${id}`, { method: 'PUT', body: JSON.stringify(values) }),
  deleteCustomer: (id: number) => request<{ ok: true }>(`/api/customers/${id}`, { method: 'DELETE' }),
  customerLedger: (id: number) => request<Ledger>(`/api/customers/${id}/ledger`),

  invoices: (params: URLSearchParams, signal?: AbortSignal) =>
    request<{ invoices: InvoiceRow[]; total: number; limit: number; offset: number; today: string }>(`/api/invoices?${params}`, { signal }),
  invoiceDetail: (id: number) => request<InvoiceDetail>(`/api/invoices/${id}`),
  createDraft: (values: Record<string, unknown>) =>
    request<InvoiceDetail>('/api/invoices', post(values)),
  /**
   * Bill an accepted offer from MOD-13. `imported` is false when this offer had
   * already been billed — the server is idempotent on the offer number, so the
   * UI can say "already billed" instead of creating a second invoice.
   */
  importOffer: (offerNumber: string) =>
    request<InvoiceDetail & { imported: boolean }>(
      '/api/invoices/import-offer',
      post({ offer_number: offerNumber }),
    ),
  /** Bill one delivery note from MOD-17 — idempotent on its number, like an offer. */
  importDeliveryNote: (number: string) =>
    request<InvoiceDetail & { imported: boolean }>(
      '/api/invoices/import-delivery-note',
      post({ delivery_note_number: number }),
    ),
  updateDraft: (id: number, values: Record<string, unknown>) =>
    request<InvoiceDetail>(`/api/invoices/${id}`, { method: 'PUT', body: JSON.stringify(values) }),
  deleteDraft: (id: number) => request<{ ok: true }>(`/api/invoices/${id}`, { method: 'DELETE' }),
  finalize: (id: number) => request<InvoiceDetail>(`/api/invoices/${id}/finalize`, post()),
  /** A partial credit note — issued at once, never changed. */
  issueCreditNote: (
    id: number,
    payload: { reason: string; issue_date?: string; lines: { description: string; quantity: number; unit?: UnitCode; unit_price_cents: number; vat_rate: number }[] },
  ) => request<CreditNote>(`/api/invoices/${id}/credit-notes`, { method: 'POST', body: JSON.stringify(payload) }),
  cancel: (id: number, reason: string) =>
    request<InvoiceDetail>(`/api/invoices/${id}/cancel`, post({ reason })),
  reversePayment: (id: number, paymentId: number, values: { kind: PaymentReversalKind; amount_cents: number; date: string; reason: string }) =>
    request<InvoiceDetail>(`/api/invoices/${id}/payments/${paymentId}/reversals`, post(values)),
  recordPayment: (id: number, values: Record<string, unknown>) =>
    request<InvoiceDetail>(`/api/invoices/${id}/payments`, post(values)),

  onlinePayments: (id: number) => request<{ configured: boolean; online_payments: OnlinePaymentRow[] }>(`/api/invoices/${id}/online-payments`),
  /** Start collecting the open amount, or be handed the page that is still open. */
  payOnline: (id: number) => request<{ payment: { status: string; checkout_url?: string | null } }>(`/api/invoices/${id}/pay`, post({})),

  // ── E-invoices and bookkeeping exports ───────────────────────────────
  /** The seller as e-invoices see it, and what each profile still misses. */
  einvoiceConfig: () =>
    request<{ seller: SellerParty; problems: Record<EInvoiceFormat, EInvoiceProblem[]> }>('/api/einvoice-config'),
  /** Whether an issued invoice can be downloaded as XRechnung / ZUGFeRD, and what is missing. */
  einvoiceStatus: (id: number) => request<EInvoiceStatus>(`/api/invoices/${id}/einvoice`),
  /** The seller as the admin maintains it — each field with its source. */
  sellerSettings: () => request<SellerSettingsResponse>('/api/settings/seller'),
  saveSellerSettings: (values: Record<string, string>) =>
    request<SellerSettingsResponse>('/api/settings/seller', { method: 'PUT', body: JSON.stringify(values) }),
  /** Overdue invoices and where each stands (derived), with the dunning settings. */
  dunning: () => request<{ rows: DunningRow[]; settings: DunningSettings }>('/api/dunning'),
  issueDunningNotice: (invoiceId: number) =>
    request<DunningNotice>(`/api/invoices/${invoiceId}/dunning-notices`, { method: 'POST' }),
  /** Every invoice whose next notice is due — `manage`. */
  dunningRun: () => request<{ issued: DunningNotice[]; skipped: DunningRunSkip[] }>('/api/dunning/run', { method: 'POST' }),
  saveDunningSettings: (settings: DunningSettings) =>
    request<{ settings: DunningSettings; updated_at: string | null; updated_by: string | null }>('/api/dunning-settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),
  /** Recurring templates, each with its due periods (derived). */
  recurring: () => request<{ templates: RecurringTemplate[]; today: string }>('/api/recurring'),
  createRecurring: (payload: RecurringPayload) =>
    request<RecurringTemplate>('/api/recurring', { method: 'POST', body: JSON.stringify(payload) }),
  updateRecurring: (id: number, payload: RecurringPayload) =>
    request<RecurringTemplate>(`/api/recurring/${id}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteRecurring: (id: number) => request<{ ok: true }>(`/api/recurring/${id}`, { method: 'DELETE' }),
  generateRecurring: (id: number) =>
    request<{ created: GeneratedDraft[]; template: RecurringTemplate }>(`/api/recurring/${id}/generate`, { method: 'POST' }),
  /** Drafts for every template's due periods — `manage`. */
  recurringRun: () => request<{ created: GeneratedDraft[] }>('/api/recurring/run', { method: 'POST' }),
  accountingSettings: () => request<AccountingSettingsResponse>('/api/accounting-settings'),
  saveAccountingSettings: (settings: AccountingSettings) =>
    request<{ settings: AccountingSettings; updated_at: string | null; updated_by: string | null }>('/api/accounting-settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),
  /**
   * Fetch an export as a file. Not a plain link: a refused export answers 422
   * with the list of missing settings, which the screen has to show.
   */
  exportFile: async (path: string): Promise<{ blob: Blob; filename: string; bookings: number }> => {
    const res = await fetch(path, { credentials: 'same-origin' });
    if (!res.ok) {
      let message = t('Request failed ({status})', { status: res.status });
      let details: FieldError[] = [];
      try {
        const body = (await res.json()) as { error?: string; details?: FieldError[] };
        if (body.error) message = saidAbout(body.error);
        if (body.details) details = body.details.map((d) => ({ ...d, message: saidAbout(d.message) }));
      } catch {
        /* non-JSON error body */
      }
      throw new ApiError(res.status, message, details);
    }
    const disposition = res.headers.get('Content-Disposition') ?? '';
    return {
      blob: await res.blob(),
      filename: /filename="([^"]+)"/.exec(disposition)?.[1] ?? 'export.csv',
      bookings: Number(res.headers.get('X-Booking-Count') ?? 0),
    };
  },

  // ── Payables: bills, and the bank file that pays them ────────────────
  /** The debtor account, and whether it is usable — read before offering a run. */
  paymentConfig: () => request<PaymentConfig>('/api/payment-config'),

  creditors: (search?: string) =>
    request<{ creditors: CreditorRow[] }>(
      `/api/creditors${search ? `?search=${encodeURIComponent(search)}` : ''}`,
    ),
  createCreditor: (values: Record<string, unknown>) => request<Creditor>('/api/creditors', post(values)),
  updateCreditor: (id: number, values: Record<string, unknown>) =>
    request<Creditor>(`/api/creditors/${id}`, { method: 'PUT', body: JSON.stringify(values) }),
  deleteCreditor: (id: number) => request<{ ok: true }>(`/api/creditors/${id}`, { method: 'DELETE' }),
  creditorHistory: (id: number) => request<{ history: CreditorHistoryEntry[] }>(`/api/creditors/${id}/history`),
  /** Repoint where the creditor is paid — `manage` only, and held until a second person confirms. */
  changeCreditorBankAccount: (id: number, values: { iban: string; bic: string | null }) =>
    request<CreditorRow>(`/api/creditors/${id}/bank-account`, { method: 'PUT', body: JSON.stringify(values) }),
  confirmCreditorBankAccount: (id: number) =>
    request<CreditorRow>(`/api/creditors/${id}/bank-account/confirm`, post({})),

  bills: (params: URLSearchParams, signal?: AbortSignal) =>
    request<{ bills: BillRow[]; total: number; limit: number; offset: number; totals: PayablesTotals; today: string }>(`/api/bills?${params}`, { signal }),
  bill: (id: number) => request<BillRow>(`/api/bills/${id}`),
  createBill: (values: Record<string, unknown>) => request<BillRow>('/api/bills', post(values)),
  updateBill: (id: number, values: Record<string, unknown>) =>
    request<BillRow>(`/api/bills/${id}`, { method: 'PUT', body: JSON.stringify(values) }),
  /** The supplier's own file, added to a bill that has none. */
  addBillDocument: (id: number, document: { content_base64: string; filename: string }) => request<BillRow>(`/api/bills/${id}/documents`, post(document)),
  archive: () => request<ArchiveStatus>('/api/archive'),
  deleteBill: (id: number) => request<{ ok: true }>(`/api/bills/${id}`, { method: 'DELETE' }),
  cancelBill: (id: number) => request<BillRow>(`/api/bills/${id}/cancel`, post()),
  markBillPaid: (id: number) => request<BillRow>(`/api/bills/${id}/mark-paid`, post()),
  checkBillMatch: (id: number) => request<BillRow>(`/api/bills/${id}/check-match`, post()),
  releaseBillMatch: (id: number, reason: string) => request<BillRow>(`/api/bills/${id}/release-match`, post({ reason })),
  /** Have PS-15 read a supplier invoice into a proposal for the form. Saves nothing. */
  /** MOD-11's approved claims to pay by transfer, and the bills they became. */
  expenseClaims: () => request<ExpenseClaimsState>('/api/expense-claims'),
  /** Take one over as a bill — idempotent on the claim number. */
  importExpenseClaim: (claimNumber: string) => request<BillRow>('/api/bills/import-expense-claim', post({ claim_number: claimNumber })),
  readBill: (document: { content_base64: string; content_type: string; filename: string }) =>
    request<{ extraction: { source: string; syntax: string | null; embedded: boolean; provider: string }; proposal: BillProposal }>('/api/bills/read', post(document)),
  /** Supplier invoices that came in by mail, and how many stand where. */
  incoming: (params: URLSearchParams) => request<IncomingList>(`/api/bills/incoming?${params}`),
  incomingMails: (params: URLSearchParams) => request<{ mails: IncomingMail[]; total: number }>(`/api/bills/incoming-mails?${params}`),
  /** Have PS-15 read one into a proposal for the form, like `readBill`. */
  readIncoming: (id: number) => request<{ proposal: BillProposal }>(`/api/bills/incoming/${id}/read`, post()),
  setIncomingAside: (id: number, reason: string) => request<IncomingBillDocument>(`/api/bills/incoming/${id}/set-aside`, post({ reason })),
  reopenIncoming: (id: number) => request<IncomingBillDocument>(`/api/bills/incoming/${id}/reopen`, post()),
  billMailbox: () => request<BillMailboxStatus>('/api/settings/bill-mailbox'),
  saveBillMailbox: (values: Record<string, unknown>) => request<BillMailboxStatus>('/api/settings/bill-mailbox', { method: 'PUT', body: JSON.stringify(values) }),
  testBillMailbox: () => request<{ mailbox: string; exists: number; unseen: number }>('/api/settings/bill-mailbox/test', post()),
  pollBillMailbox: () => request<BillMailboxPoll>('/api/settings/bill-mailbox/poll', post()),
  billReading: () => request<BillReadingState>('/api/settings/bill-reading'),
  saveBillReading: (model: BillReadingSettings['model']) =>
    request<BillReadingState>('/api/settings/bill-reading', { method: 'PUT', body: JSON.stringify({ model }) }),

  paymentRuns: () =>
    request<{ runs: PaymentRunRow[]; config: PaymentConfig }>('/api/payment-runs'),
  paymentRun: (id: number) => request<PaymentRunDetail>(`/api/payment-runs/${id}`),
  /** Produce the file. The bills in it become `scheduled` — see shared/sepa.ts. */
  createPaymentRun: (billIds: number[], executionDate: string | null) =>
    request<PaymentRunDetail>('/api/payment-runs', post({ bill_ids: billIds, execution_date: executionDate })),
  submitRun: (id: number) => request<PaymentRunDetail>(`/api/payment-runs/${id}/submit`, post()),
  refreshRun: (id: number) => request<PaymentRunDetail>(`/api/payment-runs/${id}/refresh`, post()),
  markRunExecuted: (id: number) => request<PaymentRunDetail>(`/api/payment-runs/${id}/mark-executed`, post()),
  releaseRun: (id: number) => request<PaymentRunDetail>(`/api/payment-runs/${id}/release`, post()),
  discardRun: (id: number) => request<PaymentRunDetail>(`/api/payment-runs/${id}/discard`, post()),
};

/** A file that went out: stored at its first download and served unchanged since. */
export interface IssuedDocumentInfo {
  document: string;
  format: EInvoiceFormat | 'pdf';
  number: string;
  filename: string;
  sha256: string;
  renderer: string;
  created_at: string;
  created_by: string;
}

/**
 * For a draft, what each format would refuse if it were sent now; for an
 * issued invoice, what it refuses and which files already went out. `format`
 * is the customer's — set, a draft is refused until it renders in it.
 */
export type EInvoiceStatus =
  | {
      available: false;
      reason: string;
      parties_frozen: false;
      format: EInvoiceFormatChoice | null;
      problems: Record<EInvoiceFormat, EInvoiceProblem[]>;
    }
  | {
      available: true;
      format: EInvoiceFormatChoice | null;
      parties_frozen: boolean;
      cancellation: boolean;
      problems: Record<EInvoiceFormat, EInvoiceProblem[]>;
      issued: IssuedDocumentInfo[];
    };

export interface RevenueAccount {
  account: number | null;
  bu_key?: string | null;
  tax_code?: string | null;
}

export interface AccountingSettings {
  datev: {
    consultant_number: number | null;
    client_number: number | null;
    chart: 'SKR03' | 'SKR04';
    account_length: number;
    fiscal_year_start: string;
    lock: boolean;
    debtor_start: number;
    bank_account: number | null;
    revenue: Record<string, RevenueAccount>;
  };
  bmd: {
    debtor_start: number;
    symbol: string;
    date_format: 'dd.mm.yyyy' | 'yyyymmdd';
    revenue: Record<string, RevenueAccount>;
  };
}

export interface SellerFieldState {
  key: string;
  env: string;
  value: string | null;
  setting: string | null;
  source: 'settings' | 'platform' | 'env' | 'unset';
  locked: boolean;
}

export interface SellerSettingsResponse {
  fields: SellerFieldState[];
  platform_managed: boolean;
  updated_at: string | null;
  updated_by: string | null;
  seller: SellerParty;
  problems: Record<EInvoiceFormat, EInvoiceProblem[]>;
}

export interface AccountingSettingsResponse {
  settings: AccountingSettings;
  updated_at: string | null;
  updated_by: string | null;
  suggested: Record<'SKR03' | 'SKR04', Record<string, number>>;
  revenue_keys: string[];
  revenue_labels: Record<string, string>;
}

/** The letter of a dunning notice, as it went out. */
export function dunningLetterUrl(noticeId: number): string {
  return `/api/dunning-notices/${noticeId}/pdf`;
}

/** Which document of an invoice: itself, its cancellation, or a partial credit note (by id). */
export type EInvoiceDocument = 'invoice' | 'cancellation' | number;

function documentQuery(document: EInvoiceDocument): string {
  if (typeof document === 'number') return `?credit_note=${document}`;
  return document === 'cancellation' ? '?document=cancellation' : '';
}

/** Download links for the e-invoice files of an issued invoice. */
export function xrechnungUrl(id: number, document: EInvoiceDocument = 'invoice'): string {
  return `/api/invoices/${id}/xrechnung.xml${documentQuery(document)}`;
}

/** ebInterface 6.1 — the Austrian e-invoice (e-rechnung.gv.at). */
export function ebInterfaceUrl(id: number, document: EInvoiceDocument = 'invoice'): string {
  return `/api/invoices/${id}/ebinterface.xml${documentQuery(document)}`;
}

export function zugferdUrl(id: number, document: EInvoiceDocument = 'invoice'): string {
  return `/api/invoices/${id}/zugferd.pdf${documentQuery(document)}`;
}

/** A partial credit note as a plain PDF. */
export function creditNotePdfUrl(invoiceId: number, creditNoteId: number): string {
  return `/api/invoices/${invoiceId}/credit-notes/${creditNoteId}/pdf`;
}

/** The payables figures the bills screen shows above its list. */
export interface PayablesTotals {
  open_count: number;
  open_cents: number;
  overdue_count: number;
  overdue_cents: number;
  scheduled_count: number;
  scheduled_cents: number;
}

/** The PDF of an invoice as it went out; its cancellation's; a draft's preview. */
export function invoicePdfUrl(id: number, document: 'invoice' | 'cancellation' = 'invoice'): string {
  return `/api/invoices/${id}/pdf${documentQuery(document)}`;
}

/** The invoice with what happened since — paid, open, cancelled. Drawn now, not kept. */
export function invoiceAccountPdfUrl(id: number): string {
  return `/api/invoices/${id}/pdf?view=account`;
}

/** The supplier's invoice as it arrived. */
export function billDocumentUrl(billId: number, documentId: number): string {
  return `/api/bills/${billId}/documents/${documentId}`;
}

/** A supplier invoice that came in by mail, as it arrived. */
export function incomingFileUrl(id: number): string {
  return `/api/bills/incoming/${id}/file`;
}

export interface IncomingList {
  documents: IncomingBillDocument[];
  total: number;
  counts: Record<IncomingState | 'nothing_usable', number>;
  mailbox: { enabled: boolean; last_poll: BillMailboxStatus['last_poll'] };
}

/** Whether every issued document has its copy in PS-06 (server/document-archive.ts). */
export interface ArchiveStatus {
  configured: boolean;
  archived: number;
  waiting: number;
  failing: number;
  last_error: string | null;
}

/**
 * URL of a payment run's pain.001 file — a plain link, so the browser does the
 * download and the file never passes through JavaScript. The same URL always
 * yields the same bytes: the run is frozen (server/bills.ts).
 */
export function paymentRunXmlUrl(id: number): string {
  return `/api/payment-runs/${id}/sepa.xml`;
}

/** Who may read bills in, and with what (server/bill-reading.ts). */
export interface BillReadingState extends BillReadingSettings {
  /** False when READING_URL is unset: the form is typed, as before. */
  available: boolean;
  updated_at: string | null;
  updated_by: string | null;
}

/** An approved MOD-11 claim waiting to be paid by transfer. */
export interface WaitingExpenseClaim {
  number: string;
  title: string;
  employee_name: string;
  approved_at: string;
  total_cents: number;
  has_bank_account: boolean;
}

export interface ExpenseClaimsState {
  configured: boolean;
  waiting: WaitingExpenseClaim[];
  bills: BillRow[];
  /** Why MOD-11 could not be asked, or null. */
  unreachable: string | null;
  /** Paid here, not yet confirmed by MOD-11 — sent again on the next load. */
  unreported: string[];
}
