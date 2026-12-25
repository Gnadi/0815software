import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { RfqDetail, SupplierRow } from '../../shared/types';
import { api, ApiError } from '../api';
import { centsToInput, fmtDate, fmtEur, fmtQty, parseEurToCents } from '../format';
import { DecimalInput } from './DecimalInput';
import { RfqBadge } from './StatusBadge';
import { Can } from '../access';
import { Modal } from './Modal';
import { t, tn, tx } from '../i18n';

interface Props {
  id: number;
  onBack: () => void;
  onEdit: (id: number) => void;
  onOpenPo: (id: number) => void;
  onAuthLost: () => void;
}

interface QuoteForm {
  supplierId: number;
  supplierName: string;
  validUntil: string;
  note: string;
  /** rfq_line_id → euro text input */
  prices: Record<number, string>;
}

export function RfqDetailView({ id, onBack, onEdit, onOpenPo, onAuthLost }: Props) {
  const [rfq, setRfq] = useState<RfqDetail | null>(null);
  const [suppliers, setSuppliers] = useState<SupplierRow[]>([]);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [inviteId, setInviteId] = useState('');
  const [quoteForm, setQuoteForm] = useState<QuoteForm | null>(null);

  const load = useCallback(async () => {
    try {
      const [detail, { suppliers: all }] = await Promise.all([api.rfqDetail(id), api.suppliers()]);
      setRfq(detail);
      setSuppliers(all);
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load RFQ'));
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
      setActionError(
        err instanceof ApiError
          ? [err.message, ...err.details.map((d) => d.message)].join(' · ')
          : t('Request failed'),
      );
    } finally {
      setBusy(false);
    }
  }

  function openQuoteForm(supplierId: number, supplierName: string) {
    if (!rfq) return;
    const existing = rfq.quotes.find((q) => q.supplier_id === supplierId);
    const prices: Record<number, string> = {};
    for (const line of rfq.lines) {
      const prior = existing?.lines.find((l) => l.rfq_line_id === line.id);
      prices[line.id] = prior ? centsToInput(prior.unit_price_cents) : '';
    }
    setQuoteForm({
      supplierId,
      supplierName,
      validUntil: existing?.valid_until ?? '',
      note: existing?.note ?? '',
      prices,
    });
  }

  function submitQuote(event: FormEvent) {
    event.preventDefault();
    if (!rfq || !quoteForm) return;
    const prices = rfq.lines.map((line) => ({
      rfq_line_id: line.id,
      unit_price_cents: parseEurToCents(quoteForm.prices[line.id] ?? '') ?? -1,
    }));
    void run(
      () =>
        api.upsertQuote(rfq.id, quoteForm.supplierId, {
          valid_until: quoteForm.validUntil || null,
          note: quoteForm.note.trim() || null,
          prices,
        }),
      () => setQuoteForm(null),
    );
  }

  if (error) return <div className="resource__error mono" role="alert">{error}</div>;
  if (!rfq) return <div className="boot mono">{t('LOADING…')}</div>;

  const isOpen = rfq.status === 'open' || rfq.status === 'quoted';
  const canEditLines = isOpen && rfq.quote_count === 0;
  const uninvited = suppliers.filter((s) => !rfq.invitations.some((i) => i.supplier_id === s.id));
  const bestTotal = rfq.quotes.length > 0 ? Math.min(...rfq.quotes.map((q) => q.total_cents)) : null;

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← ALL RFQS')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ PRC.01 · RFQ-{id}', { id: rfq.id })}</div>
          <h1 className="resource__title">{rfq.title}</h1>
          <p className="resource__desc">
            {[
              rfq.due_date && t('quotes due {date}', { date: fmtDate(rfq.due_date) }),
              t('{n} invited', { n: rfq.invited_count }),
              tn(rfq.quote_count, '{n} quoted', '{n} quoted'),
            ]
              .filter(Boolean)
              .join(' · ')}{' '}
            · <RfqBadge status={rfq.status} />
          </p>
        </div>
        <div className="resource__actions">
          {canEditLines && (
            <Can>
              <button className="btn btn--ghost" onClick={() => onEdit(rfq.id)}>
                {t('EDIT')}
              </button>
            </Can>
          )}
          {canEditLines && (
            <Can>
              <button
                className="btn btn--ghost"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(t('Delete this RFQ?'))) {
                    void run(() => api.deleteRfq(rfq.id), onBack);
                  }
                }}
              >
                {t('DELETE')}
              </button>
            </Can>
          )}
          {isOpen && (
            <Can>
              <button
                className="btn btn--ghost"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(t('Close without award? This is final — no more quotes, no winner.'))) {
                    void run(() => api.closeRfq(rfq.id));
                  }
                }}
              >
                {t('CLOSE W/O AWARD')}
              </button>
            </Can>
          )}
        </div>
      </div>

      {actionError && <div className="resource__error mono" role="alert">{actionError}</div>}

      {rfq.status === 'awarded' && (
        <div className="resource__desc" style={{ marginBottom: 20 }}>
          {tx('Awarded to {supplier} on {date} — {link}.', {
            supplier: <strong>{rfq.awarded_supplier_name}</strong>,
            date: fmtDate(rfq.awarded_at),
            link: (
              <button className="linklike" onClick={() => onOpenPo(rfq.awarded_po_id!)}>
                {t('open the draft purchase order')}
              </button>
            ),
          })}
        </div>
      )}
      {rfq.note && <p className="resource__desc" style={{ marginBottom: 20 }}>{rfq.note}</p>}

      <div className="section-title mono">{t('INVITATIONS')}</div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('SUPPLIER')}</th>
              <th className="mono">{t('INVITED')}</th>
              <th className="mono">{t('QUOTE')}</th>
              <th className="mono">{t('ACTIONS')}</th>
            </tr>
          </thead>
          <tbody>
            {rfq.invitations.map((inv) => (
              <tr key={inv.id}>
                <td className="table__text">{inv.supplier_name}</td>
                <td className="mono table__id">{fmtDate(inv.created_at)}</td>
                <td className="mono table__id">{inv.has_quote ? t('RECEIVED') : t('PENDING')}</td>
                <td>
                  {isOpen && (
                    <Can>
                      <button className="rowbtn mono" onClick={() => openQuoteForm(inv.supplier_id, inv.supplier_name)}>
                        {inv.has_quote ? t('EDIT QUOTE') : t('ENTER QUOTE')}
                      </button>
                    </Can>
                  )}
                </td>
              </tr>
            ))}
            {rfq.invitations.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={4}>
                  {t('NO SUPPLIERS INVITED YET')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {isOpen && uninvited.length > 0 && (
        <Can>
          <form
            className="receive-bar"
            onSubmit={(e) => {
              e.preventDefault();
              if (inviteId) void run(() => api.invite(rfq.id, Number(inviteId)), () => setInviteId(''));
            }}
          >
            <label className="field">
              <span className="field__label mono">{t('INVITE SUPPLIER')}</span>
              <select className="field__input" value={inviteId} onChange={(e) => setInviteId(e.target.value)}>
                <option value="">{t('— choose —')}</option>
                {uninvited.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn btn--primary" type="submit" disabled={busy || !inviteId}>
              {t('INVITE →')}
            </button>
          </form>
        </Can>
      )}

      <div className="section-title mono">{t('QUOTE COMPARISON')}</div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('POS')}</th>
              <th className="mono">{t('DESCRIPTION')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('QTY')}</th>
              {rfq.quotes.map((q) => (
                <th
                  key={q.id}
                  className={`mono ${bestTotal !== null && q.total_cents === bestTotal ? 'is-best' : ''}`}
                  style={{ textAlign: 'right' }}
                >
                  {q.supplier_name}
                  <span className="quote-meta">
                    {q.valid_until ? t('VALID UNTIL {date}', { date: fmtDate(q.valid_until) }) : t('NO VALIDITY DATE')}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rfq.lines.map((line) => (
              <tr key={line.id}>
                <td className="mono table__id">{line.position}</td>
                <td className="table__text">{line.description}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>
                  {fmtQty(line.quantity)} {line.unit}
                </td>
                {rfq.quotes.map((q) => {
                  const ql = q.lines.find((l) => l.rfq_line_id === line.id);
                  return (
                    <td
                      key={q.id}
                      className={`table__num mono ${bestTotal !== null && q.total_cents === bestTotal ? 'is-best' : ''}`}
                      style={{ textAlign: 'right' }}
                    >
                      {ql ? `${fmtEur(ql.unit_price_cents)} · ${fmtEur(ql.net_cents)}` : '—'}
                    </td>
                  );
                })}
              </tr>
            ))}
            {rfq.quotes.length === 0 && rfq.lines.length > 0 && (
              <tr>
                <td className="table__empty mono" colSpan={3 + rfq.quotes.length}>
                  {t('NO QUOTES YET — ENTER THEM VIA THE INVITATIONS ABOVE')}
                </td>
              </tr>
            )}
          </tbody>
          {rfq.quotes.length > 0 && (
            <tfoot>
              <tr>
                <td className="mono table__id" colSpan={3}>
                  {t('TOTAL / AWARD')}
                </td>
                {rfq.quotes.map((q) => (
                  <td
                    key={q.id}
                    className={`table__num mono ${bestTotal !== null && q.total_cents === bestTotal ? 'is-best' : ''}`}
                    style={{ textAlign: 'right' }}
                  >
                    {fmtEur(q.total_cents)}
                    {isOpen && (
                      <div style={{ marginTop: 8 }}>
                        <Can>
                          <button
                            className="rowbtn mono"
                            disabled={busy}
                            onClick={() => {
                              if (
                                window.confirm(
                                  t('Award to {supplier} for {total}? This creates a draft PO and is final.', { supplier: q.supplier_name, total: fmtEur(q.total_cents) }),
                                )
                              ) {
                                void run(async () => {
                                  const { po } = await api.award(rfq.id, q.supplier_id);
                                  onOpenPo(po.id);
                                });
                              }
                            }}
                          >
                            {t('AWARD →')}
                          </button>
                        </Can>
                      </div>
                    )}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {rfq.quotes.some((q) => q.note) && (
        <>
          <div className="section-title mono">{t('QUOTE NOTES')}</div>
          {rfq.quotes
            .filter((q) => q.note)
            .map((q) => (
              <p key={q.id} className="resource__desc">
                <strong>{q.supplier_name}:</strong> {q.note}
              </p>
            ))}
        </>
      )}

      {quoteForm && (
        <Modal onClose={() => setQuoteForm(null)}>
          <form className="modal__card" onSubmit={submitQuote}>
            <div className="modal__eyebrow mono">{t('QUOTE · {supplier}', { supplier: quoteForm.supplierName })}</div>
            <h2 className="modal__title">{t('Enter quote')}</h2>
            <p className="resource__desc" style={{ marginBottom: 16 }}>
              {t('A quote must price every line — awarding copies it 1:1 into a draft PO.')}
            </p>
            <div className="modal__fields">
              {rfq.lines.map((line) => (
                <label key={line.id} className="field" style={{ gridColumn: '1 / -1' }}>
                  <span className="field__label mono">
                    {line.position} · {line.description} — {fmtQty(line.quantity)} {line.unit} · {t('UNIT PRICE €')}{' '}
                    <span className="field__req">*</span>
                  </span>
                  <DecimalInput
                    money
                    required
                    placeholder="0,00"
                    value={quoteForm.prices[line.id] ?? ''}
                    onText={(price) => setQuoteForm({ ...quoteForm, prices: { ...quoteForm.prices, [line.id]: price } })}
                  />
                </label>
              ))}
              <label className="field">
                <span className="field__label mono">{t('VALID UNTIL')}</span>
                <input
                  className="field__input"
                  type="date"
                  value={quoteForm.validUntil}
                  onChange={(e) => setQuoteForm({ ...quoteForm, validUntil: e.target.value })}
                />
              </label>
              <label className="field">
                <span className="field__label mono">{t('NOTE')}</span>
                <input
                  className="field__input"
                  value={quoteForm.note}
                  onChange={(e) => setQuoteForm({ ...quoteForm, note: e.target.value })}
                />
              </label>
            </div>
            <div className="modal__actions">
              <button className="btn btn--ghost" type="button" onClick={() => setQuoteForm(null)}>
                {t('CANCEL')}
              </button>
              <button className="btn btn--primary" type="submit" disabled={busy}>
                {busy ? t('SAVING…') : t('SAVE QUOTE →')}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
