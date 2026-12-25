import { useCallback, useEffect, useState } from 'react';
import type { InvoiceRow } from '../../shared/types';
import { api, ApiError, type ArchiveStatus } from '../api';
import { fmtDate, fmtEur } from '../format';
import { PaymentBadge, StatusBadge } from './StatusBadge';
import { Can } from '../access';
import { Pager } from './Pager';
import { said, t, tn } from '../i18n';

const PAGE_SIZE = 50;

interface Props {
  /** Status filter to open with, from a deep link (`/invoices?status=overdue`). */
  initialStatus?: string;
  onOpen: (id: number) => void;
  onNew: () => void;
  onAuthLost: () => void;
}

const FILTERS = [
  { value: '', label: t('ALL') },
  { value: 'draft', label: t('DRAFT') },
  { value: 'sent', label: t('SENT') },
  { value: 'paid', label: t('PAID') },
  { value: 'cancelled', label: t('CANCELLED') },
  { value: 'overdue', label: t('OVERDUE') },
];

export function InvoicesView({ initialStatus, onOpen, onNew, onAuthLost }: Props) {
  const [rows, setRows] = useState<InvoiceRow[] | null>(null);
  const [search, setSearch] = useState('');
  // A status this view does not offer is dropped rather than sent to the API:
  // an unknown filter would return nothing and read as "no invoices" instead
  // of as the bad link it is.
  const [filter, setFilter] = useState(() =>
    FILTERS.some((f) => f.value !== '' && f.value === initialStatus) ? (initialStatus as string) : '',
  );
  const [error, setError] = useState('');
  // Billing an accepted offer: one prompt, one call. The server refuses an
  // unaccepted offer and is idempotent on the offer number, so the UI has no
  // state of its own to keep.
  const [importing, setImporting] = useState(false);

  // The same for a delivery note from MOD-17: one invoice per delivery.
  const importDocument = useCallback(
    async (what: 'offer' | 'delivery_note') => {
      const number = window
        .prompt(what === 'offer' ? t('Offer number to bill (e.g. AN-2026-0007):') : t('Delivery note number to bill (e.g. LS-2026-0001):'))
        ?.trim();
      if (!number) return;
      setImporting(true);
      try {
        const invoice = what === 'offer' ? await api.importOffer(number) : await api.importDeliveryNote(number);
        setError('');
        if (!invoice.imported) {
          window.alert(what === 'offer' ? t('Offer {number} was already billed — opening that invoice.', { number }) : t('Delivery note {number} was already billed — opening that invoice.', { number }));
        }
        onOpen(invoice.id);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) onAuthLost();
        else setError(err instanceof Error ? err.message : what === 'offer' ? t('Failed to import the offer') : t('Failed to import the delivery note'));
      } finally {
        setImporting(false);
      }
    },
    [onOpen, onAuthLost],
  );

  // A copy missing in the archive is nobody's error message at the time: the
  // invoice went out. So it is said here until it is there.
  const [archive, setArchive] = useState<ArchiveStatus | null>(null);
  useEffect(() => {
    void api.archive().then(setArchive, () => undefined);
  }, []);

  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);

  // A new search or filter starts again at the first page: page 3 of the old
  // result set may not exist in the new one.
  useEffect(() => setOffset(0), [search, filter]);

  useEffect(() => {
    // Debounced, and the previous request aborted, so a fast typist neither
    // fires a query per keystroke nor sees an older answer land last.
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
        if (search.trim()) params.set('search', search.trim());
        if (filter === 'overdue') params.set('overdue', '1');
        else if (filter) params.set('status', filter);
        const page = await api.invoices(params, controller.signal);
        setRows(page.invoices);
        setTotal(page.total);
        setError('');
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) onAuthLost();
        else setError(err instanceof Error ? err.message : t('Failed to load invoices'));
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [search, filter, offset, onAuthLost]);

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.01 · BILLING')}</div>
          <h1 className="resource__title">{t('Invoices')}</h1>
          <p className="resource__desc">{t('draft → sent → paid; cancellations keep their number.')}</p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn" onClick={() => void importDocument('offer')} disabled={importing}>
              {importing ? t('IMPORTING…') : t('IMPORT OFFER')}
            </button>
          </Can>
          <Can>
            <button className="btn" onClick={() => void importDocument('delivery_note')} disabled={importing}>
              {t('BILL DELIVERY NOTE')}
            </button>
          </Can>
          <Can>
            <button className="btn btn--primary" onClick={onNew}>
              {t('+ NEW DRAFT')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {archive && archive.configured && archive.failing > 0 && (
        <div className="resource__error mono" role="alert">
          {tn(archive.waiting, '{n} issued document is not in the archive (PS-06) yet: {problem} · sent again every five minutes.', '{n} issued documents are not in the archive (PS-06) yet: {problem} · sent again every five minutes.', { problem: said(archive.last_error ?? '') })}
        </div>
      )}

      <div className="toolbar">
        <input aria-label={t('Search number or customer')}
          className="field__input toolbar__search"
          placeholder={t('Search number or customer…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select aria-label={t('Show')} className="field__input toolbar__filter" value={filter} onChange={(e) => setFilter(e.target.value)}>
          {FILTERS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
        <span className="toolbar__count mono">{rows ? tn(total, '{n} INVOICE', '{n} INVOICES') : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('NUMBER')}</th>
              <th className="mono">{t('CUSTOMER')}</th>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono">{t('ISSUED')}</th>
              <th className="mono">{t('DUE')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('NET')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('GROSS')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('PAID')}</th>
              <th className="mono">{t('PAYMENT')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((inv) => (
              <tr key={inv.id} className={inv.overdue ? 'is-overdue' : ''} onClick={() => onOpen(inv.id)}>
                <td className="mono">
                  <button className="linklike mono" onClick={() => onOpen(inv.id)}>
                    {inv.number ?? t('DRAFT #{id}', { id: inv.id })}
                  </button>
                </td>
                <td>{inv.customer_name}</td>
                <td>
                  <StatusBadge status={inv.status} overdue={inv.overdue} />
                </td>
                <td className="mono table__id">{inv.issue_date ? fmtDate(inv.issue_date) : '—'}</td>
                <td className="mono table__id">{inv.due_date ? fmtDate(inv.due_date) : '—'}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(inv.net_cents)}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(inv.gross_cents)}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(inv.paid_cents)}</td>
                <td>{inv.status === 'sent' || inv.status === 'paid' ? <PaymentBadge status={inv.payment_status} /> : '—'}</td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={9}>
                  {t('NO INVOICES MATCH')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager offset={offset} limit={PAGE_SIZE} total={total} onOffset={setOffset} />
    </div>
  );
}
