import { Fragment, useCallback, useEffect, useState, type FormEvent } from 'react';
import { computeTotals, creditVatRounding, withVatRounding } from '../../shared/money';
import type { CreditNote, InvoiceDetail as Detail, Payment, PaymentReversalKind } from '../../shared/types';
import { api, ApiError, creditNotePdfUrl, ebInterfaceUrl, invoiceAccountPdfUrl, invoicePdfUrl, xrechnungUrl, zugferdUrl, type EInvoiceStatus } from '../api';
import { centsToInput, fmtDate, fmtEur, fmtQty, parseEurToCents } from '../format';
import { fieldName } from '../field-names';
import { decimalText, parseDecimal } from '../numbers';
import { DecimalInput } from './DecimalInput';
import type { UnitCode } from '../../shared/units';
import { saidAbout } from '../server-texts';
import { UNIT_NAME, withUnitLabel } from '../units';
import { PaymentBadge, StatusBadge } from './StatusBadge';
import { Can } from '../access';
import { OnlinePayments } from './OnlinePayments';
import { fmtRate } from '../../shared/vat';
import { Modal } from './Modal';
import { t, verbatim } from '../i18n';

interface Props {
  id: number;
  onBack: () => void;
  onEdit: (id: number) => void;
  onOpenLedger: (customerId: number) => void;
  onAuthLost: () => void;
}

export function InvoiceDetail({ id, onBack, onEdit, onOpenLedger, onAuthLost }: Props) {
  const [invoice, setInvoice] = useState<Detail | null>(null);
  const [einvoice, setEinvoice] = useState<EInvoiceStatus | null>(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [crediting, setCrediting] = useState(false);
  const [reversing, setReversing] = useState<Payment | null>(null);
  const [payAmount, setPayAmount] = useState('');
  const [payDate, setPayDate] = useState('');
  const [payNote, setPayNote] = useState('');

  const load = useCallback(async () => {
    try {
      const detail = await api.invoiceDetail(id);
      setInvoice(detail);
      // Drafts too: what is missing has to be filled in before sending.
      setEinvoice(await api.einvoiceStatus(id).catch(() => null));
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load invoice'));
    }
  }, [id, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<unknown>, after?: () => void) {
    setBusy(true);
    setActionError('');
    try {
      await action();
      after?.();
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      setActionError(err instanceof Error ? err.message : t('Request failed'));
    } finally {
      setBusy(false);
    }
  }

  function submitPayment(event: FormEvent) {
    event.preventDefault();
    const cents = parseEurToCents(payAmount);
    if (cents === null) return; // the field says so and holds the form
    void run(
      () =>
        api.recordPayment(id, {
          amount_cents: cents,
          date: payDate || undefined,
          note: payNote.trim() || null,
        }),
      () => {
        setPayAmount('');
        setPayDate('');
        setPayNote('');
      },
    );
  }

  if (error) return <div className="resource__error mono" role="alert">{error}</div>;
  if (!invoice) return <div className="boot mono">{t('LOADING…')}</div>;

  const isDraft = invoice.status === 'draft';
  const canPay = invoice.status === 'sent';
  // A credited invoice is corrected further by credit notes, never cancelled
  // on top of them (the server refuses it too).
  const canCredit = invoice.status === 'sent' || invoice.status === 'paid';
  const canCancel = canCredit && invoice.credit_notes.length === 0;

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← ALL INVOICES')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.01 · BILLING')}</div>
          <h1 className="resource__title">{invoice.number ?? t('Draft #{id}', { id: invoice.id })}</h1>
          <p className="resource__desc">
            <button className="linklike" onClick={() => onOpenLedger(invoice.customer_id)}>
              {invoice.customer_name}
            </button>
            {invoice.issue_date && <> {t('· issued {date}', { date: fmtDate(invoice.issue_date) })}</>}
            {invoice.due_date && <> {t('· due {date}', { date: fmtDate(invoice.due_date) })}</>}
            {' · '}
            <StatusBadge status={invoice.status} overdue={invoice.overdue} />
            {invoice.origin_reference && <> {t('· bills {document}', { document: invoice.origin_reference.replace(/^mod-17-orders-delivery:/, '') })}</>}
            {invoice.replaces.length > 0 && <> {t('· replaces {numbers}', { numbers: invoice.replaces.map((r) => r.number).join(', ') })}</>}
          </p>
        </div>
        <div className="resource__actions">
          <a className="btn btn--ghost" href={invoicePdfUrl(invoice.id)} target="_blank" rel="noreferrer">
            {t('PDF ↓')}
          </a>
          {invoice.status === 'cancelled' && (
            <a className="btn btn--ghost" href={invoicePdfUrl(invoice.id, 'cancellation')} target="_blank" rel="noreferrer">
              {t('CANCELLATION PDF ↓')}
            </a>
          )}
          {!isDraft && (invoice.status === 'cancelled' || invoice.paid_cents > 0) && (
            <a
              className="btn btn--ghost"
              href={invoiceAccountPdfUrl(invoice.id)}
              target="_blank"
              rel="noreferrer"
              title={t('With what was paid, or the cancellation — for information; the PDF beside it is the invoice as it went out')}
            >
              {t('WITH ACCOUNT STATUS ↓')}
            </a>
          )}
          {isDraft && (
            <>
              <Can>
                <button className="btn btn--ghost" onClick={() => onEdit(invoice.id)}>
                  {t('EDIT')}
                </button>
              </Can>
              <Can>
                <button
                  className="btn btn--ghost"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(t('Delete this draft? Drafts have no number, so nothing is lost.'))) {
                      void run(() => api.deleteDraft(invoice.id), onBack);
                    }
                  }}
                >
                  {t('DELETE')}
                </button>
              </Can>
              <Can>
                <button
                  className="btn btn--primary"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(t('Send this invoice to {customer} over {amount}? It gets its number and can no longer be changed — only cancelled or credited.', { customer: invoice.customer_name, amount: fmtEur(invoice.gross_cents) }))) {
                      void run(() => api.finalize(invoice.id));
                    }
                  }}
                >
                  {t('SEND — ASSIGN NUMBER →')}
                </button>
              </Can>
            </>
          )}
          {canCredit && invoice.creditable.some((r) => r.base_cents > 0) && (
            <Can>
              <button className="btn btn--ghost" disabled={busy} onClick={() => setCrediting(true)}>
                {t('CREDIT NOTE')}
              </button>
            </Can>
          )}
          {canCancel && (
            <Can>
              <button className="btn btn--ghost" disabled={busy} onClick={() => setCancelling(true)}>
                {t('CANCEL INVOICE')}
              </button>
            </Can>
          )}
        </div>
      </div>

      {actionError && <div className="resource__error mono" role="alert">{actionError}</div>}

      {invoice.status === 'cancelled' && (
        <div className="resource__error mono" role="alert">
          {t('CANCELLED {date} — {reason} · the number {number} is kept; issue a new invoice for corrections.', { date: invoice.cancelled_on ? fmtDate(invoice.cancelled_on) : '', reason: invoice.cancellation_reason, number: invoice.number })}
        </div>
      )}

      <div className="stat-row">
        <div className="stat">
          <div className="stat__label mono">{t('NET')}</div>
          <div className="stat__value">{fmtEur(invoice.net_cents)}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('VAT')}</div>
          <div className="stat__value">{fmtEur(invoice.vat_cents)}</div>
        </div>
        <div className="stat stat--total">
          <div className="stat__label mono">{t('GROSS')}</div>
          <div className="stat__value">{fmtEur(invoice.gross_cents)}</div>
        </div>
        {invoice.credited_cents > 0 && (
          <div className="stat">
            <div className="stat__label mono">{t('CREDITED')}</div>
            <div className="stat__value">{fmtEur(-invoice.credited_cents)}</div>
          </div>
        )}
        <div className="stat">
          <div className="stat__label mono">{t('PAID')}</div>
          <div className="stat__value">{fmtEur(invoice.paid_cents)}</div>
        </div>
        {canPay && (
          <div className="stat">
            <div className="stat__label mono">{t('OPEN')}</div>
            <div className="stat__value">{fmtEur(invoice.open_cents)}</div>
          </div>
        )}
      </div>

      <div className="section-title mono">{t('LINE ITEMS')}</div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('POS')}</th>
              <th className="mono">{t('DESCRIPTION')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('QTY')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('UNIT PRICE')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('VAT')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('NET')}</th>
            </tr>
          </thead>
          <tbody>
            {invoice.lines.map((line) => (
              <tr key={line.id}>
                <td className="mono table__id">{line.position}</td>
                <td>{line.description}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{withUnitLabel(fmtQty(line.quantity), line.unit)}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(line.unit_price_cents)}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{t('{rate}%', { rate: fmtRate(line.vat_rate) })}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(line.net_cents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="section-title mono">{t('VAT SUMMARY')}</div>
      <div className="totals">
        {invoice.vat_breakdown.map((r) => (
          <div key={r.rate} className="totals__row mono">
            <span>
              {t('{rate}% OF {base}', { rate: fmtRate(r.rate), base: fmtEur(r.base_cents) })}
            </span>
            <span className="table__num">{fmtEur(r.vat_cents)}</span>
          </div>
        ))}
        <div className="totals__row totals__row--gross mono">
          <span>{t('GROSS')}</span>
          <span className="table__num">{fmtEur(invoice.gross_cents)}</span>
        </div>
      </div>

      {invoice.note && (
        <>
          <div className="section-title mono">{t('NOTE')}</div>
          <p className="resource__desc">{invoice.note}</p>
        </>
      )}

      {(invoice.delivery_date || invoice.period_start || invoice.buyer_reference || invoice.tax_exemption_category) && (
        <p className="resource__desc mono">
          {invoice.period_start && invoice.period_end && (
            <>{t('SERVICE PERIOD {from} – {to} ·', { from: fmtDate(invoice.period_start), to: fmtDate(invoice.period_end) })} </>
          )}
          {invoice.delivery_date && <>{t('SERVICE DATE {date} ·', { date: fmtDate(invoice.delivery_date) })} </>}
          {invoice.buyer_reference && <>{t('BUYER REF {reference} ·', { reference: invoice.buyer_reference })} </>}
          {invoice.tax_exemption_category && (
            <>{t('0 % VAT: {category}', { category: [invoice.tax_exemption_category, invoice.tax_exemption_reason].filter(Boolean).join(' — ') })}</>
          )}
        </p>
      )}

      {einvoice && !einvoice.available && (
        <>
          <div className="section-title mono">{t('E-INVOICE · BEFORE SENDING')}</div>
          <DraftEInvoicePanel status={einvoice} />
        </>
      )}

      {einvoice?.available && (
        <>
          <div className="section-title mono">{t('E-INVOICE · XRECHNUNG / ZUGFERD / EBINTERFACE')}</div>
          <EInvoicePanel id={invoice.id} status={einvoice} creditNotes={invoice.credit_notes} />
        </>
      )}

      {invoice.credit_notes.length > 0 && (
        <>
          <div className="section-title mono">{t('CREDIT NOTES')}</div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th className="mono">{t('NUMBER')}</th>
                  <th className="mono">{t('DATE')}</th>
                  <th className="mono">{t('REASON')}</th>
                  <th className="mono" style={{ textAlign: 'right' }}>{t('GROSS')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {invoice.credit_notes.map((n) => (
                  <tr key={n.id}>
                    <td className="mono">{n.number}</td>
                    <td className="mono table__id">{fmtDate(n.issue_date)}</td>
                    <td className="note-cell">
                      {n.reason} <span className="table__id">· {n.actor}</span>
                    </td>
                    <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(n.gross_cents)}</td>
                    <td className="table__rowactions">
                      <a className="rowbtn mono" href={creditNotePdfUrl(invoice.id, n.id)} target="_blank" rel="noreferrer">
                        {t('PDF ↓')}
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {!isDraft && (
        <>
          <div className="section-title mono">
            {t('PAYMENTS ·')} <PaymentBadge status={invoice.payment_status} />
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th className="mono">{t('DATE')}</th>
                  <th className="mono" style={{ textAlign: 'right' }}>{t('AMOUNT')}</th>
                  <th className="mono">{t('NOTE')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {invoice.payments.map((p) => (
                  <Fragment key={p.id}>
                    <tr>
                      <td className="mono table__id">{fmtDate(p.date)}</td>
                      <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(p.amount_cents)}</td>
                      <td className="note-cell">{p.note}</td>
                      <td style={{ textAlign: 'right' }}>
                        {leftOf(p) > 0 && (
                          <Can level="manage">
                            <button className="linklike" type="button" onClick={() => setReversing(p)}>
                              {t('Take back')}
                            </button>
                          </Can>
                        )}
                      </td>
                    </tr>
                    {p.reversals.map((r) => (
                      <tr key={`r${r.id}`}>
                        <td className="mono table__id">{fmtDate(r.date)}</td>
                        <td className="table__num mono" style={{ textAlign: 'right' }}>−{fmtEur(r.amount_cents)}</td>
                        <td className="note-cell" colSpan={2}>
                          {REVERSAL_LABELS[r.kind]}: {r.reason} ({r.actor})
                        </td>
                      </tr>
                    ))}
                  </Fragment>
                ))}
                {invoice.payments.length === 0 && (
                  <tr>
                    <td className="table__empty mono" colSpan={4}>
                      {t('NO PAYMENTS RECORDED')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {canPay && (
            <Can>
              <form className="receive-bar" onSubmit={submitPayment}>
                <label className="field">
                  <span className="field__label mono">
                    {t('AMOUNT €')} <span className="field__req">*</span>
                  </span>
                  <DecimalInput money required className="field__input receive-input" placeholder="0,00" value={payAmount} onText={setPayAmount} />
                </label>
                <label className="field">
                  <span className="field__label mono">{t('DATE')}</span>
                  <input
                    className="field__input"
                    type="date"
                    value={payDate}
                    onChange={(e) => setPayDate(e.target.value)}
                  />
                </label>
                <label className="field" style={{ minWidth: 220 }}>
                  <span className="field__label mono">{t('NOTE')}</span>
                  <input className="field__input" value={payNote} onChange={(e) => setPayNote(e.target.value)} />
                </label>
                <button className="btn btn--primary" type="submit" disabled={busy || !payAmount}>
                  {t('RECORD PAYMENT →')}
                </button>
                <span className="receive-bar__hint mono">{t('OVERPAYMENT IS REJECTED — {amount} OPEN', { amount: fmtEur(invoice.open_cents) })}</span>
              </form>
            </Can>
          )}

          <OnlinePayments invoiceId={invoice.id} openCents={invoice.open_cents} payable={canPay && invoice.open_cents > 0} onChanged={load} onAuthLost={onAuthLost} />
        </>
      )}

      {reversing && (
        <ReversalForm
          payment={reversing}
          busy={busy}
          onClose={() => setReversing(null)}
          onSubmit={(values) => void run(() => api.reversePayment(invoice.id, reversing.id, values), () => setReversing(null))}
        />
      )}

      {crediting && (
        <CreditNoteForm
          invoice={invoice}
          busy={busy}
          onClose={() => setCrediting(false)}
          onSubmit={(payload) => void run(() => api.issueCreditNote(invoice.id, payload), () => setCrediting(false))}
        />
      )}

      {cancelling && (
        <Modal onClose={() => setCancelling(false)}>
          <form
            className="modal__card"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => api.cancel(invoice.id, cancelReason), () => setCancelling(false));
            }}
          >
            <div className="modal__eyebrow mono">{t('CANCEL {number}{#void}', { number: invoice.number })}</div>
            <h2 className="modal__title">{t('Cancel invoice')}</h2>
            <p className="resource__desc" style={{ marginBottom: 16 }}>
              {t('The number {number} is kept forever — cancellation is a status, not a deletion. Issue a new invoice for a correction.', { number: invoice.number })}
            </p>
            <label className="field" style={{ marginBottom: 20 }}>
              <span className="field__label mono">
                {t('REASON')} <span className="field__req">*</span>
              </span>
              <input
                className="field__input"
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                autoFocus
              />
            </label>
            <div className="modal__actions">
              <button className="btn btn--ghost" type="button" onClick={() => setCancelling(false)}>
                {t('KEEP INVOICE')}
              </button>
              <button className="btn btn--primary" type="submit" disabled={busy || !cancelReason.trim()}>
                {t('CANCEL INVOICE →')}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

const FORMAT_LABELS = {
  xrechnung: t('XRECHNUNG (XML)'),
  zugferd: t('ZUGFERD (PDF/A-3)'),
  ebinterface: t('EBINTERFACE 6.1 (XML)'),
} as const;

function ProblemList({ problems }: { problems: { term: string; field: string; message: string }[] }) {
  return (
    <ul className="note-cell" style={{ margin: '6px 0 0', paddingLeft: 18, textTransform: 'none' }}>
      {problems.map((p) => (
        <li key={`${p.term}-${p.field}`}>
          {p.term}: {saidAbout(p.message)} <span className="table__id">({fieldName(p.field)})</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * What each e-invoice format would still refuse if this draft were sent now.
 * Once it is sent, its parties and lines are frozen and a missing field can
 * only be supplied by cancelling and issuing again — so this is the moment.
 * The customer's own format is the one sending is refused for.
 */
function DraftEInvoicePanel({ status }: { status: Extract<EInvoiceStatus, { available: false }> }) {
  const required = status.format && status.format !== 'none' ? status.format : null;
  return (
    <div className="totals">
      <div className="totals__row mono">
        <span className="table__id" style={{ textTransform: 'none' }}>
          {required
            ? t('This customer receives {format}: sending is refused until it is complete.', { format: FORMAT_LABELS[required] })
            : status.format === 'none'
              ? t('This customer receives no e-invoice; nothing is checked when sending.')
              : t('No e-invoice format is set for this customer, so nothing is checked when sending. Set one on the customer if they need an e-invoice.')}
        </span>
      </div>
      {(Object.keys(FORMAT_LABELS) as (keyof typeof FORMAT_LABELS)[]).map((key) => {
        const problems = status.problems[key];
        return (
          <div key={key} className="totals__row mono" style={{ alignItems: 'flex-start', gap: 16 }}>
            <span>
              {FORMAT_LABELS[key]}
              {key === required && ` · ${t('REQUIRED')}`}
              {problems.length > 0 && <ProblemList problems={problems} />}
            </span>
            <span className="table__id">{problems.length === 0 ? t('READY') : t('{count} MISSING', { count: problems.length })}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * The e-invoice downloads of an issued invoice. Each format is offered only
 * when it would validate; otherwise the missing fields are listed with their
 * business terms (EN 16931 numbering, also for ebInterface), which is what
 * the server would refuse with. A file is stored at its first download and
 * served unchanged afterwards; the ones that went out are listed with their
 * SHA-256.
 */
function EInvoicePanel({
  id,
  status,
  creditNotes,
}: {
  id: number;
  status: Extract<EInvoiceStatus, { available: true }>;
  creditNotes: CreditNote[];
}) {
  const urls = { xrechnung: xrechnungUrl, zugferd: zugferdUrl, ebinterface: ebInterfaceUrl };
  return (
    <div className="totals">
      {(Object.keys(FORMAT_LABELS) as (keyof typeof FORMAT_LABELS)[]).map((key) => {
        const problems = status.problems[key];
        // A file that went out is served as stored, whatever today's check says
        // (an invoice from before frozen parties reads today's master data).
        const delivered = status.issued.some((d) => d.document === 'invoice' && d.format === key);
        const url = urls[key];
        return (
          <div key={key} className="totals__row mono" style={{ alignItems: 'flex-start', gap: 16 }}>
            <span>
              {FORMAT_LABELS[key]}
              {key === status.format && ` · ${t('CUSTOMER FORMAT')}`}
              {problems.length > 0 && !delivered && <ProblemList problems={problems} />}
            </span>
            {problems.length === 0 || delivered ? (
              <span style={{ display: 'flex', gap: 8 }}>
                <a className="btn btn--ghost" href={url(id)}>
                  {t('INVOICE ↓')}
                </a>
                {status.cancellation && (
                  <a className="btn btn--ghost" href={url(id, 'cancellation')}>
                    {t('CANCELLATION ↓')}
                  </a>
                )}
                {creditNotes.map((n) => (
                  <a key={n.id} className="btn btn--ghost" href={url(id, n.id)}>
                    {n.number.split('-').at(-1)} ↓
                  </a>
                ))}
              </span>
            ) : (
              <span className="table__id">{t('{count} MISSING', { count: problems.length })}</span>
            )}
          </div>
        );
      })}
      {status.parties_frozen &&
        (Object.keys(FORMAT_LABELS) as (keyof typeof FORMAT_LABELS)[]).some((k) => status.problems[k].length > 0) && (
          <div className="totals__row mono">
            <span className="table__id" style={{ textTransform: 'none' }}>
              {t('Frozen at issue: the missing fields cannot be added to this invoice any more. If the customer needs that format, cancel the invoice and send a new one once the master data is complete.')}
            </span>
          </div>
        )}
      {!status.parties_frozen && (
        <div className="totals__row mono">
          <span className="table__id">
            {t('Issued before e-invoicing existed: seller and customer are read from today’s master data.')}
          </span>
        </div>
      )}
      {status.issued.length > 0 && (
        <div className="totals__row mono" style={{ alignItems: 'flex-start' }}>
          <span className="table__id" style={{ textTransform: 'none' }}>
            {t('Sent as stored — each file is kept as first downloaded:')}
            <ul className="note-cell" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {status.issued.map((d) => (
                <li key={`${d.document}-${d.format}`}>
                  {d.filename} · {fmtDate(d.created_at)} · {d.created_by} · {verbatim('SHA-256')} {d.sha256.slice(0, 16)}…
                </li>
              ))}
            </ul>
          </span>
        </div>
      )}
    </div>
  );
}

interface CreditLine {
  description: string;
  quantity: string;
  /** The invoice line's: what was billed in hours is credited in hours. */
  unit: UnitCode;
  unitPrice: string;
  vatRate: number;
  include: boolean;
}

const REVERSAL_LABELS: Record<PaymentReversalKind, string> = {
  correction: t('Recorded wrongly'),
  returned: t('Money went back'),
};

/** What of a payment is not taken back yet. */
const leftOf = (payment: Payment) => payment.amount_cents - payment.reversals.reduce((sum, r) => sum + r.amount_cents, 0);

function ReversalForm({
  payment,
  busy,
  onClose,
  onSubmit,
}: {
  payment: Payment;
  busy: boolean;
  onClose: () => void;
  onSubmit: (values: { kind: PaymentReversalKind; amount_cents: number; date: string; reason: string }) => void;
}) {
  const [kind, setKind] = useState<PaymentReversalKind>('correction');
  const [amount, setAmount] = useState(centsToInput(leftOf(payment)));
  // A correction belongs to the day of the wrong entry; money that went back
  // has a day of its own, which the person has to know.
  const [date, setDate] = useState(payment.date);
  const [reason, setReason] = useState('');
  return (
    <Modal onClose={onClose}>
      <form
        className="modal__card"
        onSubmit={(e) => {
          e.preventDefault();
          const cents = parseEurToCents(amount);
          if (cents !== null) onSubmit({ kind, amount_cents: cents, date, reason: reason.trim() });
        }}
      >
        <div className="modal__eyebrow mono">{t('PAYMENT OF {date}', { date: fmtDate(payment.date) })}</div>
        <h2 className="modal__title">{t('Take payment back')}</h2>
        <p className="resource__desc" style={{ marginBottom: 16 }}>
          {t('The payment of {amount} stays on record; what is taken back is written beside it and is open again.', { amount: fmtEur(payment.amount_cents) })}
        </p>
        {(['correction', 'returned'] as const).map((k) => (
          <label key={k} style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 8 }}>
            <input
              type="radio"
              name="reversal-kind"
              checked={kind === k}
              onChange={() => {
                setKind(k);
                setDate(k === 'correction' ? payment.date : '');
              }}
            />
            <span>{k === 'correction' ? t('Recorded wrongly — this money never arrived for this invoice') : t('The money went back — returned direct debit, refund')}</span>
          </label>
        ))}
        <div className="editor__meta" style={{ marginTop: 12 }}>
          <label className="field">
            <span className="field__label mono">
              {t('AMOUNT €')} <span className="field__req">*</span>
            </span>
            <DecimalInput money required value={amount} onText={setAmount} />
          </label>
          <label className="field">
            <span className="field__label mono">{t('DATE')}</span>
            <input className="field__input" type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
        </div>
        <label className="field" style={{ margin: '12px 0 20px' }}>
          <span className="field__label mono">
            {t('REASON')} <span className="field__req">*</span>
          </span>
          <input className="field__input" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} />
        </label>
        <div className="modal__actions">
          <button className="btn btn--ghost" type="button" onClick={onClose}>
            {t('KEEP PAYMENT')}
          </button>
          <button className="btn btn--primary" type="submit" disabled={busy || !reason.trim() || !amount}>
            {t('TAKE BACK →')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * The partial credit note: the invoice's lines as a starting point, each
 * switched on and adjusted — a returned item is its quantity, a price
 * reduction its amount. Issued at once with its own number; the server
 * refuses more than is left per VAT rate.
 */
function CreditNoteForm({
  invoice,
  busy,
  onClose,
  onSubmit,
}: {
  invoice: Detail;
  busy: boolean;
  onClose: () => void;
  onSubmit: (payload: { reason: string; issue_date?: string; lines: { description: string; quantity: number; unit: UnitCode; unit_price_cents: number; vat_rate: number }[] }) => void;
}) {
  const [reason, setReason] = useState('');
  const [date, setDate] = useState('');
  const [lines, setLines] = useState<CreditLine[]>(
    invoice.lines.map((l) => ({
      description: l.description,
      quantity: decimalText(l.quantity),
      unit: l.unit,
      unitPrice: centsToInput(l.unit_price_cents),
      vatRate: l.vat_rate,
      include: false,
    })),
  );
  const setLine = (i: number, patch: Partial<CreditLine>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const chosen = lines.filter((l) => l.include);
  const own = computeTotals(
    chosen.map((l) => ({
      quantity: parseDecimal(l.quantity) ?? 0,
      unit_price_cents: parseEurToCents(l.unitPrice) ?? 0,
      vat_rate: l.vatRate,
    })),
    // The server rounds the credit note as its invoice; so does the preview.
    invoice.line_rounding,
  );
  const totals = withVatRounding(own, creditVatRounding(own, invoice.creditable));

  return (
    <Modal onClose={onClose}>
      <form
        className="modal__card"
        style={{ maxWidth: 760 }}
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit({
            reason: reason.trim(),
            issue_date: date || undefined,
            lines: chosen.map((l) => ({
              description: l.description,
              quantity: parseDecimal(l.quantity) ?? NaN,
              unit: l.unit,
              unit_price_cents: parseEurToCents(l.unitPrice) ?? -1,
              vat_rate: l.vatRate,
            })),
          });
        }}
      >
        <div className="modal__eyebrow mono">{t('CREDIT NOTE ON {number}', { number: invoice.number })}</div>
        <h2 className="modal__title">{t('Partial credit note')}</h2>
        <p className="resource__desc" style={{ marginBottom: 16 }}>
          {t('Its own document with its own number, issued at once and never changed. Still creditable: {amounts}.', { amounts: invoice.creditable
            .filter((r) => r.base_cents > 0)
            .map((r) => t('{amount} net at {rate} %', { amount: fmtEur(r.base_cents), rate: fmtRate(r.rate) }))
            .join(' · ') })}
        </p>
        {lines.map((line, i) => (
          <div key={i} className="inv-line">
            <label className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <input type="checkbox" checked={line.include} onChange={(e) => setLine(i, { include: e.target.checked })} />
              <input className="field__input" value={line.description} disabled={!line.include} onChange={(e) => setLine(i, { description: e.target.value })} />
            </label>
            <label className="field">
              <span className="field__label mono">{t('QTY')}</span>
              <DecimalInput required value={line.quantity} disabled={!line.include} onText={(quantity) => setLine(i, { quantity })} />
            </label>
            <span className="mono table__id">{UNIT_NAME[line.unit]}</span>
            <label className="field">
              <span className="field__label mono">{t('UNIT PRICE €')}</span>
              <DecimalInput money required value={line.unitPrice} disabled={!line.include} onText={(unitPrice) => setLine(i, { unitPrice })} />
            </label>
            <span className="mono table__id">{t('{rate}%', { rate: fmtRate(line.vatRate) })}</span>
          </div>
        ))}
        <div className="editor__meta" style={{ marginTop: 12 }}>
          <label className="field editor__note">
            <span className="field__label mono">
              {t('REASON')} <span className="field__req">*</span>
            </span>
            <input className="field__input" value={reason} placeholder={t('e.g. 2 units returned')} onChange={(e) => setReason(e.target.value)} />
          </label>
          <label className="field">
            <span className="field__label mono">{t('DATE')}</span>
            <input className="field__input" type="date" value={date} title={t('Empty → today')} onChange={(e) => setDate(e.target.value)} />
          </label>
        </div>
        <div className="totals__row totals__row--gross mono">
          <span>{t('CREDIT GROSS')}</span>
          <span className="table__num">{fmtEur(totals.gross_cents)}</span>
        </div>
        <div className="modal__actions">
          <button className="btn btn--ghost" type="button" onClick={onClose}>
            {t('CANCEL')}
          </button>
          <button className="btn btn--primary" type="submit" disabled={busy || !reason.trim() || chosen.length === 0}>
            {t('ISSUE CREDIT NOTE →')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
