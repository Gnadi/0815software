import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { BillLine, BillMatchState, BillProposal, BillRow, BillStatus, CreditorRow, FieldError, IncomingBillDocument, PaymentConfig } from '../../shared/types';
import { api, ApiError, billDocumentUrl, type BillReadingState, type PayablesTotals } from '../api';
import { centsToInput, fmtEur, parseEurToCents } from '../format';
import { DecimalInput } from './DecimalInput';
import { Can, useCan } from '../access';
import { ExpenseClaimsPanel } from './ExpenseClaimsPanel';
import { Pager } from './Pager';
import { fmtDate } from '../when';
import { fmtRate } from '../../shared/vat';
import { DocumentPreview, IncomingDocuments, senderOf } from './IncomingDocuments';
import { Modal } from './Modal';

const PAGE_SIZE = 50;

/**
 * BILLS — what we owe, and the bank file that pays it.
 *
 * The screen is built around one action: tick the bills to pay, and get a
 * pain.001 file to upload in your online banking. Everything else on it exists
 * to make that action safe — the debtor banner (this installation's own IBAN
 * has to be real before anything can be paid), the status column (a scheduled
 * bill is already in a file and cannot be touched), and the selection total,
 * which is the number that will be on the bank's screen.
 */

interface Props {
  /** From a link or a notification: only this bill is listed. */
  billId?: number;
  onShowAll: () => void;
  onOpenRun: (id: number) => void;
  onAuthLost: () => void;
}

interface BillForm {
  id: number | null;
  creditor_id: string;
  reference: string;
  remittance: string;
  amount: string;
  issue_date: string;
  due_date: string;
  note: string;
  po_number: string;
  net: string;
  /** The supplier's lines — read from the document or kept from the bill; never typed here. */
  lines: BillLine[];
}

const EMPTY_BILL: BillForm = {
  id: null,
  creditor_id: '',
  reference: '',
  remittance: '',
  amount: '',
  issue_date: '',
  due_date: '',
  note: '',
  po_number: '',
  net: '',
  lines: [],
};

/** The three-way match, in one word; the reason is in the tooltip. */
const MATCH_LABEL: Record<Exclude<BillMatchState, 'not_linked'>, { text: string; cls: string }> = {
  not_checked: { text: 'NOT CHECKED', cls: 'badge--overdue' },
  matched: { text: 'MATCHED', cls: 'badge--bill-paid' },
  held: { text: 'HELD', cls: 'badge--overdue' },
  released: { text: 'RELEASED', cls: 'badge--bill-scheduled' },
};

/** How a bill was read, for people: "e-invoice:cii:pdf" → "ZUGFeRD / Factur-X (CII in PDF)". */
export function readFromText(readFrom: string): string {
  if (readFrom === 'text') return 'the document text';
  if (readFrom.startsWith('model:')) return `a model (${readFrom.slice(6)}) — check every field`;
  const [, syntax, pdf] = readFrom.split(':');
  const name = syntax === 'ubl' ? 'UBL' : syntax === 'ebinterface' ? 'ebInterface' : 'CII';
  return pdf ? `the e-invoice inside the PDF (${name})` : `the e-invoice (${name})`;
}

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

const DOCUMENT_TYPES = '.pdf,.xml,.txt,image/png,image/jpeg,application/pdf,application/xml,text/xml,text/plain';

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  // In chunks: String.fromCharCode(...bytes) overflows the stack on a scan.
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const STATUS_LABEL: Record<BillStatus, string> = {
  open: 'OPEN',
  scheduled: 'SCHEDULED',
  paid: 'PAID',
  cancelled: 'CANCELLED',
};

const FILTERS: { value: string; label: string }[] = [
  { value: '', label: 'ALL BILLS' },
  { value: 'open', label: 'OPEN' },
  { value: 'overdue', label: 'OVERDUE' },
  { value: 'scheduled', label: 'SCHEDULED' },
  { value: 'paid', label: 'PAID' },
  { value: 'cancelled', label: 'CANCELLED' },
];

export function BillsView({ billId, onShowAll, onOpenRun, onAuthLost }: Props) {
  const [rows, setRows] = useState<BillRow[] | null>(null);
  const [totals, setTotals] = useState<PayablesTotals | null>(null);
  const [creditors, setCreditors] = useState<CreditorRow[]>([]);
  const [config, setConfig] = useState<PaymentConfig | null>(null);
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  // Ticked bills by id, with their amount: a run may span pages, and the
  // total under the table must count the ticks the page no longer shows.
  const [selected, setSelected] = useState<Map<number, number>>(new Map());
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [executionDate, setExecutionDate] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<BillForm | null>(null);
  const [formError, setFormError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [reading, setReading] = useState<BillReadingState | null>(null);
  /** What PS-15 read for the bill in the form — null when it is typed. */
  const [proposal, setProposal] = useState<BillProposal | null>(null);
  /** The file of a new bill, kept with it as it arrived. */
  const [original, setOriginal] = useState<{ content_base64: string; filename: string } | null>(null);
  /** The document from the mailbox the form is for; it is the original of the bill. */
  const [incoming, setIncoming] = useState<IncomingBillDocument | null>(null);
  const [opening, setOpening] = useState<number | null>(null);
  const [saved, setSaved] = useState(0);
  const canEdit = useCan();

  const handle = useCallback(
    (err: unknown, fallback: string) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      // With the details: "cannot be turned into a bank file" alone does not say what to fix.
      else setError(err instanceof ApiError ? [err.message, ...err.details.map((d) => d.message)].join(' — ') : err instanceof Error ? err.message : fallback);
    },
    [onAuthLost],
  );

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (filter === 'overdue') params.set('overdue', '1');
      else if (filter) params.set('status', filter);
      if (search.trim()) params.set('search', search.trim());
      const [bills, creditorList, paymentConfig] = await Promise.all([
        api.bills(params, signal),
        api.creditors(),
        api.paymentConfig(),
      ]);
      // It may stand on any page of the list, or be paid by now.
      const linked = billId === undefined ? null : await api.bill(billId);
      if (signal?.aborted) return;
      setRows(linked ? [linked] : bills.bills);
      setTotal(linked ? 1 : bills.total);
      setTotals(bills.totals);
      setCreditors(creditorList.creditors);
      setConfig(paymentConfig);
      if (executionDate === '') setExecutionDate(bills.today);
      // Drop anything on this page that is no longer payable — a bill someone
      // else settled must not stay ticked. Ticks on other pages are kept, so
      // a run can be put together across pages; the server refuses any bill
      // that stopped being open meanwhile.
      setSelected((current) => {
        const gone = new Set(bills.bills.filter((b) => b.status !== 'open').map((b) => b.id));
        return new Map([...current].filter(([id]) => !gone.has(id)));
      });
      setError('');
    } catch (err) {
      if (signal?.aborted) return;
      handle(err, 'Failed to load bills');
    }
  }, [billId, filter, search, offset, executionDate, handle]);

  // A new search or filter starts again at the first page.
  useEffect(() => setOffset(0), [filter, search]);

  useEffect(() => {
    // Debounced, and the previous request aborted, so an older answer can
    // never land after a newer one.
    const controller = new AbortController();
    const t = setTimeout(() => void load(controller.signal), 300);
    return () => {
      clearTimeout(t);
      controller.abort();
    };
  }, [load]);

  useEffect(() => {
    api.billReading().then(setReading, () => setReading(null));
  }, []);

  /** The form with what was read — or empty, for a document nobody could read. */
  function openForm(p: BillProposal | null, from: { original?: { content_base64: string; filename: string }; incoming?: IncomingBillDocument }): void {
    setProposal(p);
    setOriginal(from.original ?? null);
    setIncoming(from.incoming ?? null);
    setFormError('');
    setFieldErrors([]);
    setForm(
      p === null
        ? EMPTY_BILL
        : {
            ...EMPTY_BILL,
            creditor_id: p.creditor ? String(p.creditor.id) : '',
            reference: p.reference ?? '',
            remittance: p.remittance ?? '',
            amount: p.amount_cents === null ? '' : centsToInput(p.amount_cents),
            issue_date: p.issue_date ?? '',
            due_date: p.due_date ?? '',
            po_number: p.po_number ?? '',
            net: p.net_cents === null ? '' : centsToInput(p.net_cents),
            lines: p.lines,
          },
    );
  }

  /** Reading happens now, not on arrival — and one that fails leaves the document beside an empty form. */
  async function openIncoming(document: IncomingBillDocument): Promise<void> {
    if (!reading?.available) {
      openForm(null, { incoming: document });
      return;
    }
    setOpening(document.id);
    setError('');
    try {
      openForm((await api.readIncoming(document.id)).proposal, { incoming: document });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      openForm(null, { incoming: document });
      setFormError(`Type it from the document — it could not be read: ${err instanceof Error ? err.message : 'request failed'}`);
    } finally {
      setOpening(null);
    }
  }

  async function readDocument(file: File): Promise<void> {
    if (file.size > MAX_DOCUMENT_BYTES) {
      setError('The document is larger than 10 MB');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const content_base64 = await fileToBase64(file);
      const { proposal: p } = await api.readBill({ content_base64, content_type: file.type || 'application/octet-stream', filename: file.name });
      openForm(p, { original: { content_base64, filename: file.name } });
    } catch (err) {
      handle(err, 'Could not read the document');
    } finally {
      setBusy(false);
    }
  }

  /** The original for the bill being entered, or — with an id — for one already there. */
  async function takeOriginal(file: File, billId: number | null): Promise<void> {
    const say = billId === null ? setFormError : setError;
    if (file.size > MAX_DOCUMENT_BYTES) {
      say('The document is larger than 10 MB');
      return;
    }
    const document = { content_base64: await fileToBase64(file), filename: file.name };
    if (billId === null) {
      setOriginal(document);
      setFormError('');
    } else await act(() => api.addBillDocument(billId, document), 'Could not keep the document');
  }

  async function createProposedCreditor(): Promise<void> {
    const wanted = proposal?.new_creditor;
    if (!wanted || !form) return;
    setBusy(true);
    try {
      const created = await api.createCreditor({ name: wanted.name, iban: wanted.iban, bic: wanted.bic });
      setCreditors((await api.creditors()).creditors);
      setForm({ ...form, creditor_id: String(created.id) });
      setProposal({ ...proposal, new_creditor: null, creditor: { id: created.id, name: created.name, matched_by: 'iban' } });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not create the creditor');
      if (err instanceof ApiError) setFieldErrors(err.details);
    } finally {
      setBusy(false);
    }
  }

  // Which fields of a read bill to compare with the document; none on a bill typed by hand.
  const marks: BillProposal['check'] = form?.id === null && proposal ? proposal.check : {};
  const selectable = (rows ?? []).filter((b) => b.status === 'open');
  const selectedCents = [...selected.values()].reduce((sum, cents) => sum + cents, 0);

  function toggle(bill: BillRow): void {
    setSelected((current) => {
      const next = new Map(current);
      if (next.has(bill.id)) next.delete(bill.id);
      else next.set(bill.id, bill.amount_cents);
      return next;
    });
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!form) return;
    setBusy(true);
    setFormError('');
    setFieldErrors([]);
    try {
      const cents = parseEurToCents(form.amount);
      if (cents === null || cents <= 0) {
        setFormError('Amount must be a positive number, e.g. 384,20');
        return;
      }
      const net = form.po_number.trim() === '' && form.net.trim() === '' ? null : parseEurToCents(form.net);
      if (form.po_number.trim() !== '' && (net === null || net < 0)) {
        setFormError('A bill for a purchase order needs its net amount, e.g. 320,17');
        return;
      }
      const values = {
        po_number: form.po_number.trim() || null,
        net_cents: net,
        creditor_id: Number(form.creditor_id),
        reference: form.reference.trim(),
        remittance: form.remittance.trim() || null,
        amount_cents: cents,
        issue_date: form.issue_date || null,
        due_date: form.due_date,
        note: form.note.trim() || null,
        // A bill read from its document says so, and which document it was.
        ...(form.id === null && proposal ? { read_from: proposal.read_from, document_sha256: proposal.document_sha256 } : {}),
        ...(form.id === null && original ? { document: original } : {}),
        ...(form.id === null && incoming ? { incoming_id: incoming.id } : {}),
        lines: form.lines.map(({ position: _position, ...line }) => line),
      };
      if (form.id === null) await api.createBill(values);
      else await api.updateBill(form.id, values);
      setForm(null);
      setProposal(null);
      setOriginal(null);
      setIncoming(null);
      setSaved((n) => n + 1);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      setFormError(err instanceof Error ? err.message : 'Request failed');
      if (err instanceof ApiError) setFieldErrors(err.details);
    } finally {
      setBusy(false);
    }
  }

  async function act(run: () => Promise<unknown>, fallback: string): Promise<void> {
    setBusy(true);
    try {
      await run();
      await load();
      setError('');
    } catch (err) {
      handle(err, fallback);
    } finally {
      setBusy(false);
    }
  }

  async function pay(): Promise<void> {
    setBusy(true);
    try {
      const run = await api.createPaymentRun([...selected.keys()], executionDate || null);
      setSelected(new Map());
      await load();
      onOpenRun(run.id);
    } catch (err) {
      handle(err, 'Could not produce the payment file');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">§ INV.04 · PAYABLES</div>
          <h1 className="resource__title">Bills</h1>
          <p className="resource__desc">
            What we owe, and the SEPA credit transfer file that pays it — pain.001, for upload in your
            online banking.
          </p>
        </div>
        <div className="resource__actions">
          {reading?.available && (
            <Can>
              <label className="btn" title="An e-invoice (XRechnung, ZUGFeRD, ebInterface), a PDF, or — with a model set in Settings — a scan">
                READ FROM DOCUMENT
                <input
                  type="file"
                  accept={DOCUMENT_TYPES}
                  hidden
                  disabled={busy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) void readDocument(file);
                  }}
                />
              </label>
            </Can>
          )}
          <Can>
            <button
              className="btn btn--primary"
              disabled={creditors.length === 0}
              title={creditors.length === 0 ? 'Add a creditor first' : undefined}
              onClick={() => {
                openForm(null, {});
                setForm({ ...EMPTY_BILL, creditor_id: String(creditors[0]?.id ?? '') });
              }}
            >
              + NEW BILL
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      {canEdit && <IncomingDocuments saved={saved} opening={opening} onOpen={(d) => void openIncoming(d)} onAuthLost={onAuthLost} />}

      <ExpenseClaimsPanel onImported={() => void load()} onAuthLost={onAuthLost} />

      {/* The debtor account. Unusable, and nothing can be paid at all — so it
          says so here, before anyone selects a single bill. */}
      {config && !config.ready && (
        <div className="resource__error mono" role="alert">
          {config.problem} · set SELLER_IBAN to your own account and restart.
        </div>
      )}

      {totals && (
        <div className="stat-row">
          <div className="stat">
            <div className="stat__label mono">OPEN</div>
            <div className="stat__value">{fmtEur(totals.open_cents)}</div>
            <div className="stat__sub mono">{totals.open_count} BILLS</div>
          </div>
          <div className="stat">
            <div className="stat__label mono">OVERDUE</div>
            <div className="stat__value">{fmtEur(totals.overdue_cents)}</div>
            <div className="stat__sub mono">{totals.overdue_count} BILLS</div>
          </div>
          <div className="stat">
            <div className="stat__label mono">SCHEDULED</div>
            <div className="stat__value">{fmtEur(totals.scheduled_cents)}</div>
            <div className="stat__sub mono">{totals.scheduled_count} IN A RUN</div>
          </div>
          <div className="stat">
            <div className="stat__label mono">PAYING FROM</div>
            <div className="stat__value stat__value--small mono">{config?.debtor_iban || '—'}</div>
            <div className="stat__sub mono">{config?.pain_version.toUpperCase()}</div>
          </div>
        </div>
      )}

      <div className="toolbar">
        {billId === undefined ? (
          <>
            <input aria-label="Search reference or creditor"
              className="field__input toolbar__search"
              placeholder="Search reference or creditor…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select aria-label="Show" className="field__input toolbar__filter" value={filter} onChange={(e) => setFilter(e.target.value)}>
              {FILTERS.map((f) => (
                <option key={f.value} value={f.value}>
                  {f.label}
                </option>
              ))}
            </select>
          </>
        ) : (
          <button className="btn" onClick={onShowAll}>
            SHOW ALL BILLS
          </button>
        )}
        <span className="toolbar__count mono">{rows ? `${total} BILLS` : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">
                <input
                  type="checkbox"
                  aria-label="Select all payable bills"
                  checked={selectable.length > 0 && selectable.every((b) => selected.has(b.id))}
                  disabled={selectable.length === 0}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setSelected((current) => {
                      const next = new Map(current);
                      for (const b of selectable) {
                        if (on) next.set(b.id, b.amount_cents);
                        else next.delete(b.id);
                      }
                      return next;
                    });
                  }}
                />
              </th>
              <th className="mono">CREDITOR</th>
              <th className="mono">REFERENCE</th>
              <th className="mono">DUE</th>
              <th className="mono">STATUS</th>
              <th className="mono table__num">AMOUNT</th>
              <th className="mono">ACTIONS</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((b) => (
              <tr key={b.id}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={`Pay ${b.reference}`}
                    disabled={b.status !== 'open'}
                    checked={selected.has(b.id)}
                    onChange={() => toggle(b)}
                  />
                </td>
                <td>
                  <div>{b.creditor_name}</div>
                  <div className="mono table__id">{b.creditor_iban}</div>
                </td>
                <td>
                  <div
                    className="mono"
                    title={[b.read_from ? `Read from ${readFromText(b.read_from)}` : null, b.lines.length > 0 ? `${b.lines.length} lines` : null].filter(Boolean).join(' · ') || undefined}
                  >
                    {b.reference}
                    {b.read_from && <span className="table__id"> ⎘</span>}
                  </div>
                  {b.payment_reference !== b.reference && (
                    <div className="mono table__id">→ {b.payment_reference}</div>
                  )}
                  {b.documents.map((d) => (
                    <div key={d.id}>
                      <a className="linklike mono" href={billDocumentUrl(b.id, d.id)} title={`As it arrived · added by ${d.created_by} · SHA-256 ${d.sha256}`}>
                        {d.filename} ↓
                      </a>
                    </div>
                  ))}
                  {b.incoming && (
                    <div className="mono table__id" title={`${b.incoming.from_address ?? 'no sender'} · ${b.incoming.subject}`}>
                      BY MAIL · {fmtDate(b.incoming.received_at)}
                    </div>
                  )}
                </td>
                <td className="mono table__id">{b.due_date}</td>
                <td>
                  <span className={`badge mono badge--bill-${b.status}`}>{STATUS_LABEL[b.status]}</span>
                  {b.overdue && <span className="badge mono badge--overdue">OVERDUE</span>}
                  {b.expense_claim && <div className="mono table__id" title="An employee's approved expense claim from time tracking">EXPENSE CLAIM</div>}
                  {b.match.state !== 'not_linked' && (b.status === 'open' || b.match.state !== 'matched') && (
                    <div
                      className="mono table__id"
                      title={[b.match.check?.message, b.match.release ? `Released by ${b.match.release.actor}: ${b.match.release.reason}` : null, b.match.last_error ? `Last attempt failed: ${b.match.last_error.message}` : null]
                        .filter(Boolean)
                        .join('\n')}
                    >
                      {b.po_number} · <span className={`badge mono ${MATCH_LABEL[b.match.state].cls}`}>{MATCH_LABEL[b.match.state].text}</span>
                      {b.match.state === 'held' && b.match.check && <div>{b.match.check.message}</div>}
                    </div>
                  )}
                </td>
                <td className="table__num">{fmtEur(b.amount_cents)}</td>
                <td>
                  <div className="table__rowactions">
                    {b.documents.length === 0 && !b.expense_claim && (
                      <Can>
                        <label className="rowbtn mono" title="Keep the supplier's invoice as it arrived — it has to stay unaltered for years">
                          ADD ORIGINAL
                          <input
                            type="file"
                            accept={DOCUMENT_TYPES}
                            hidden
                            disabled={busy}
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.target.value = '';
                              if (file) void takeOriginal(file, b.id);
                            }}
                          />
                        </label>
                      </Can>
                    )}
                    {b.status === 'scheduled' && b.payment_run_id !== null && (
                      <button className="rowbtn mono" onClick={() => onOpenRun(b.payment_run_id!)}>
                        RUN →
                      </button>
                    )}
                    {b.status === 'open' && (
                      <>
                        <Can>
                          <button
                            className="rowbtn mono"
                            onClick={() => {
                              openForm(null, {});
                              setForm({
                                id: b.id,
                                creditor_id: String(b.creditor_id),
                                reference: b.reference,
                                remittance: b.remittance ?? '',
                                amount: centsToInput(b.amount_cents),
                                issue_date: b.issue_date ?? '',
                                due_date: b.due_date,
                                note: b.note ?? '',
                                po_number: b.po_number ?? '',
                                net: b.net_cents === null ? '' : centsToInput(b.net_cents),
                                lines: b.lines,
                              });
                            }}
                          >
                            EDIT
                          </button>
                        </Can>
                        {(b.match.state === 'held' || b.match.state === 'not_checked') && (
                          <Can>
                            <button
                              className="rowbtn mono"
                              disabled={busy}
                              title="Ask MOD-06 again — after the goods arrived"
                              onClick={() => void act(() => api.checkBillMatch(b.id), 'Could not check the match')}
                            >
                              CHECK AGAIN
                            </button>
                          </Can>
                        )}
                        {b.match.state === 'held' && (
                          <Can level="manage">
                            <button
                              className="rowbtn mono"
                              disabled={busy}
                              title="Pay it anyway — with a reason that stays on record"
                              onClick={() => {
                                const reason = window.prompt(`Release ${b.reference} for payment although the match holds it? Why:`);
                                if (reason && reason.trim()) void act(() => api.releaseBillMatch(b.id, reason.trim()), 'Could not release the bill');
                              }}
                            >
                              RELEASE
                            </button>
                          </Can>
                        )}
                        <Can>
                          <button
                            className="rowbtn mono"
                            disabled={busy}
                            title="Settled outside this app — cash, card, standing order"
                            onClick={() => void act(() => api.markBillPaid(b.id), 'Could not settle the bill')}
                          >
                            MARK PAID
                          </button>
                        </Can>
                        {/* A claim's bill is paid, never cancelled (server/expense-claims.ts). */}
                        {!b.expense_claim && <Can>
                          <button
                            className="rowbtn rowbtn--danger mono"
                            disabled={busy}
                            onClick={() => {
                              if (window.confirm(`Cancel ${b.reference}? It stays on file, unpaid.`)) {
                                void act(() => api.cancelBill(b.id), 'Could not cancel the bill');
                              }
                            }}
                          >
                            CANCEL
                          </button>
                        </Can>}
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={7}>
                  NO BILLS MATCH
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager offset={offset} limit={PAGE_SIZE} total={total} onOffset={setOffset} />

      {/* The action the screen exists for. */}
      <div className="payrun">
        <div className="payrun__figure">
          <div className="mono payrun__label">SELECTED</div>
          <div className="payrun__total">{fmtEur(selectedCents)}</div>
          <div className="mono payrun__label">{selected.size} TRANSFER(S)</div>
        </div>
        <label className="field payrun__date">
          <span className="field__label mono">EXECUTION DATE</span>
          <input
            className="field__input"
            type="date"
            value={executionDate}
            onChange={(e) => setExecutionDate(e.target.value)}
          />
        </label>
        <Can level="manage">
          <button
            className="btn btn--primary"
            disabled={busy || selected.size === 0 || !(config?.ready ?? false)}
            title={config?.ready ? undefined : config?.problem ?? undefined}
            onClick={() => void pay()}
          >
            {busy ? 'WORKING…' : 'CREATE PAYMENT FILE →'}
          </button>
        </Can>
      </div>

      {form && (
        <Modal onClose={() => setForm(null)}>
          <div className={incoming ? 'modal__card modal__card--beside' : 'modal__card'}>
            {incoming && <DocumentPreview document={incoming} />}
            <form onSubmit={(e) => void submit(e)}>
              <div className="modal__eyebrow mono">{form.id === null ? 'NEW BILL' : 'EDIT BILL'}</div>
              <h2 className="modal__title">{form.id === null ? 'Record a bill' : form.reference}</h2>
              {formError && <div className="modal__error mono" role="alert">{formError}</div>}
              {fieldErrors.length > 0 && (
                <div className="modal__error mono" role="alert">
                  {fieldErrors.map((e) => `${e.field}: ${e.message}`).join(' · ')}
                </div>
              )}
              {incoming && (
                <div className="readbox">
                  <div>
                    Came by mail on {fmtDate(incoming.received_at)}, stating {senderOf(incoming)} as its sender. Anybody can write that: whom you pay, and into which account, is what the document says
                    compared with the creditor on file.
                  </div>
                  {!proposal && incoming.on_bill !== null && <div className="readbox__warn">⚠ The same file is on bill #{incoming.on_bill} already</div>}
                  {creditors.length === 0 && !proposal?.new_creditor && <div className="readbox__warn">There is no creditor yet: add the supplier under Creditors first.</div>}
                </div>
              )}
              {form.id === null && proposal && (
                <div className="readbox mono">
                  <div>READ FROM {readFromText(proposal.read_from).toUpperCase()} — CHECK, THEN SAVE</div>
                  {proposal.creditor && (
                    <div className="readbox__ok">
                      Creditor {proposal.creditor.name}, found by {proposal.creditor.matched_by === 'iban' ? 'its IBAN' : 'its name'}
                    </div>
                  )}
                  {proposal.new_creditor && (
                    <div>
                      Not a creditor yet: {proposal.new_creditor.name} <CheckMark how={proposal.check.supplier} /> · {proposal.new_creditor.iban}{' '}
                      <CheckMark how={proposal.check.iban} />{' '}
                      <button type="button" className="rowbtn mono" disabled={busy} onClick={() => void createProposedCreditor()}>
                        CREATE CREDITOR
                      </button>
                    </div>
                  )}
                  {proposal.warnings.map((w) => (
                    <div key={w} className="readbox__warn">
                      ⚠ {w}
                    </div>
                  ))}
                </div>
              )}
              <div className="modal__fields">
                <label className="field" style={{ gridColumn: '1 / -1' }}>
                  <span className="field__label mono">
                    CREDITOR <span className="field__req">*</span>
                  </span>
                  <select
                    className="field__input"
                    value={form.creditor_id}
                    onChange={(e) => setForm({ ...form, creditor_id: e.target.value })}
                  >
                    {form.creditor_id === '' && <option value="">— choose a creditor —</option>}
                    {creditors.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} — {c.iban}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span className="field__label mono">
                    THEIR INVOICE NO. <span className="field__req">*</span> <CheckMark how={marks.reference} />
                  </span>
                  <input
                    className="field__input"
                    value={form.reference}
                    onChange={(e) => setForm({ ...form, reference: e.target.value })}
                    autoFocus
                  />
                </label>
                <label className="field">
                  <span className="field__label mono">
                    AMOUNT (GROSS) <span className="field__req">*</span> <CheckMark how={marks.amount} />
                  </span>
                  <DecimalInput
                    money
                    placeholder="384,20"
                    value={form.amount}
                    onText={(amount) => setForm({ ...form, amount })}
                  />
                </label>
                <label className="field">
                  <span className="field__label mono">BILL DATE <CheckMark how={marks.issue_date} /></span>
                  <input
                    className="field__input"
                    type="date"
                    value={form.issue_date}
                    onChange={(e) => setForm({ ...form, issue_date: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span className="field__label mono">
                    DUE <span className="field__req">*</span> <CheckMark how={marks.due_date} />
                  </span>
                  <input
                    className="field__input"
                    type="date"
                    value={form.due_date}
                    onChange={(e) => setForm({ ...form, due_date: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span className="field__label mono">PURCHASE ORDER (MOD-06) <CheckMark how={marks.po_number} /></span>
                  <input
                    className="field__input"
                    placeholder="PO-2026-0007 — matched before payment"
                    value={form.po_number}
                    onChange={(e) => setForm({ ...form, po_number: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span className="field__label mono">NET AMOUNT {form.po_number.trim() !== '' && <span className="field__req">*</span>} <CheckMark how={marks.net} /></span>
                  <DecimalInput
                    money
                    placeholder="POs are priced net"
                    value={form.net}
                    onText={(net) => setForm({ ...form, net })}
                  />
                </label>
                <label className="field" style={{ gridColumn: '1 / -1' }}>
                  <span className="field__label mono">PAYMENT REFERENCE <CheckMark how={marks.remittance} /></span>
                  <input
                    className="field__input"
                    placeholder="Leave blank to use their invoice number"
                    value={form.remittance}
                    onChange={(e) => setForm({ ...form, remittance: e.target.value })}
                  />
                </label>
                <label className="field" style={{ gridColumn: '1 / -1' }}>
                  <span className="field__label mono">NOTE</span>
                  <textarea
                    className="field__input"
                    rows={2}
                    value={form.note}
                    onChange={(e) => setForm({ ...form, note: e.target.value })}
                  />
                </label>
              </div>
              {form.id === null && !incoming && (
                <label className="field">
                  <span className="field__label mono">ORIGINAL INVOICE — KEPT AS IT ARRIVED</span>
                  {original ? (
                    <span className="mono">
                      {original.filename}
                      {!proposal && (
                        <button type="button" className="rowbtn mono" onClick={() => setOriginal(null)}>
                          REMOVE
                        </button>
                      )}
                    </span>
                  ) : (
                    <input
                      className="field__input"
                      type="file"
                      accept={DOCUMENT_TYPES}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void takeOriginal(file, null);
                      }}
                    />
                  )}
                </label>
              )}
              {form.lines.length > 0 && <BillLines form={form} onChange={(lines) => setForm({ ...form, lines })} />}
              <div className="modal__actions">
                <button className="btn btn--ghost" type="button" onClick={() => setForm(null)}>
                  CANCEL
                </button>
                <button className="btn btn--primary" type="submit" disabled={busy}>
                  {busy ? 'SAVING…' : 'SAVE →'}
                </button>
              </div>
            </form>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** Beside a field's label: nobody read this off a label for certain — compare it. */
function CheckMark({ how }: { how?: 'model' | 'guess' | 'doubtful' }) {
  if (!how) return null;
  return <span className={how === 'doubtful' ? 'checkmark checkmark--bad' : 'checkmark'}>{how === 'doubtful' ? 'DIFFERS FROM LABEL' : how === 'model' ? 'READ BY AI — CHECK' : 'GUESSED — CHECK'}</span>;
}

/**
 * The supplier's lines in the form: shown as the document has them, with
 * their sum beside the bill's net. A difference is not an error — an
 * allowance or a charge on the whole invoice is legal — but a person sees it.
 * Lines can be dropped, not typed: they are a copy of the document.
 */
function BillLines({ form, onChange }: { form: BillForm; onChange: (lines: BillLine[]) => void }) {
  const sum = form.lines.reduce((acc, l) => acc + l.net_cents, 0);
  const net = form.net.trim() === '' ? null : parseEurToCents(form.net);
  const renumber = (lines: BillLine[]) => lines.map((l, i) => ({ ...l, position: i + 1 }));
  return (
    <div className="billlines">
      <div className="billlines__head mono">
        <span>THEIR LINES · {form.lines.length}</span>
        <button type="button" className="rowbtn mono" onClick={() => onChange([])}>
          REMOVE ALL
        </button>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">POS</th>
              <th className="mono">DESCRIPTION</th>
              <th className="mono table__num">QTY</th>
              <th className="mono table__num">PRICE</th>
              <th className="mono table__num">VAT</th>
              <th className="mono table__num">NET</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {form.lines.map((l) => (
              <tr key={l.position}>
                <td className="mono table__id">{l.position}</td>
                <td>
                  {l.description}
                  {l.item_id && <div className="mono table__id">{l.item_id}</div>}
                </td>
                <td className="mono table__num">
                  {l.quantity ?? '—'}
                  {l.unit_code ? ` ${l.unit_code}` : ''}
                </td>
                <td className="mono table__num">{l.unit_price_cents === null ? '—' : fmtEur(l.unit_price_cents)}</td>
                <td className="mono table__num">{l.vat_rate === null ? '—' : `${fmtRate(l.vat_rate)}%`}</td>
                <td className="mono table__num">{fmtEur(l.net_cents)}</td>
                <td>
                  <button
                    type="button"
                    className="rowbtn mono"
                    title="Remove this line"
                    onClick={() => onChange(renumber(form.lines.filter((x) => x.position !== l.position)))}
                  >
                    ×
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className={`billlines__sum mono ${net !== null && net !== sum ? 'readbox__warn' : ''}`}>
        LINES {fmtEur(sum)} NET
        {net !== null && (net === sum ? ' = THE BILL\'S NET' : ` · THE BILL SAYS ${fmtEur(net)} — AN ALLOWANCE OR CHARGE ON THE WHOLE INVOICE?`)}
      </div>
    </div>
  );
}
