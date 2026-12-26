import { useState } from 'react';
import type { ExpenseMileage, ExpenseReceipt, ExpenseTrip } from '../../../shared/expense-types';
import { api, ApiError, receiptFileUrl } from '../../api';
import { fmtEur } from '../../format';
import { newClientId, removeFromOutbox, type OutboxItem } from '../../pwa/outbox';
import { CATEGORY_LABEL, fmtKm, fmtLocal } from './common';
import { fmtDate, fmtDateTime } from '../../when';
import { said, t, tn } from '../../i18n';

/**
 * What is recorded and not yet claimed — on the server, and still on this
 * device — and the one action that makes a claim of it.
 */

interface Props {
  trips: ExpenseTrip[];
  mileage: ExpenseMileage[];
  receipts: ExpenseReceipt[];
  waiting: OutboxItem[];
  online: boolean;
  onChanged: (message?: string) => void;
  onSendNow: () => void;
  onAuthLost: () => void;
}

const KIND_LABEL: Record<OutboxItem['kind'], string> = { receipt: t('RECEIPT{#bill of an expense}'), trip: t('TRIP'), mileage: t('MILEAGE') };

type Key = `${'trip' | 'mileage' | 'receipt'}:${number}`;

export function ItemsPanel({ trips, mileage, receipts, waiting, online, onChanged, onSendNow, onAuthLost }: Props) {
  const all = new Set<Key>([...trips.map((trip) => `trip:${trip.id}` as Key), ...mileage.map((m) => `mileage:${m.id}` as Key), ...receipts.map((r) => `receipt:${r.id}` as Key)]);
  const [selected, setSelected] = useState<Set<Key> | null>(null);
  const chosen = selected ?? all;
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const toggle = (key: Key) => {
    const next = new Set(chosen);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected(next);
  };
  const ids = (kind: string) => [...chosen].filter((k) => k.startsWith(`${kind}:`)).map((k) => Number(k.split(':')[1]));
  const total =
    trips.filter((trip) => chosen.has(`trip:${trip.id}`)).reduce((a, trip) => a + trip.total_cents, 0) +
    mileage.filter((m) => chosen.has(`mileage:${m.id}`)).reduce((a, m) => a + m.amount_cents, 0) +
    receipts.filter((r) => chosen.has(`receipt:${r.id}`)).reduce((a, r) => a + r.reimbursable_cents, 0);
  const blocked = [
    ...trips.filter((trip) => chosen.has(`trip:${trip.id}`) && trip.rate_problem).map((trip) => said(trip.rate_problem!)),
    ...mileage.filter((m) => chosen.has(`mileage:${m.id}`) && m.rate_problem).map((m) => said(m.rate_problem!)),
    ...receipts.filter((r) => chosen.has(`receipt:${r.id}`) && r.file_missing).map((r) => t('The receipt from {merchant} needs its picture', { merchant: r.merchant })),
  ];

  async function act(work: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError('');
    try {
      await work();
      setSelected(null);
      setTitle('');
      onChanged(done);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError && err.details.length > 0 ? err.details.map((d) => d.message).join(' · ') : err instanceof Error ? err.message : t('Failed'));
    } finally {
      setBusy(false);
    }
  }

  const remove = (question: string, work: () => Promise<unknown>) => {
    if (window.confirm(question)) void act(work, t('Deleted'));
  };

  return (
    <div>
      {waiting.length > 0 && (
        <div className="itemlist">
          <div className="section-title mono">{t('ON THIS DEVICE, NOT SENT YET · {count}', { count: waiting.length })}</div>
          {waiting.map((w) => (
            <div key={w.id} className="item">
              <div className="item__main">
                <div>{w.label}</div>
                <div className="mono item__meta">
                  {KIND_LABEL[w.kind]} · {fmtDateTime(w.created_at)}
                  {w.file ? ` · ${t('WITH PICTURE')}` : ''}
                </div>
                {w.error && <div className="mono item__error" role="alert">{t('REFUSED: {error}', { error: w.error })}</div>}
              </div>
              <button type="button" className="rowbtn rowbtn--danger mono" onClick={() => window.confirm(t('Discard "{label}" from this device?', { label: w.label })) && void removeFromOutbox(w.id).then(() => onChanged(t('Discarded')))}>
                {t('DISCARD')}
              </button>
            </div>
          ))}
          <button type="button" className="btn" disabled={!online} onClick={onSendNow}>
            {online ? t('SEND NOW') : t('OFFLINE — SENT WHEN THE CONNECTION IS BACK')}
          </button>
        </div>
      )}

      <div className="itemlist">
        <div className="section-title mono">{t('RECORDED, NOT CLAIMED')}</div>
        {all.size === 0 && <div className="table__empty mono">{t('Nothing open. Capture a receipt, a trip or a drive.')}</div>}
        {trips.map((trip) => (
          <label key={`t${trip.id}`} className="item">
            <input type="checkbox" checked={chosen.has(`trip:${trip.id}`)} onChange={() => toggle(`trip:${trip.id}`)} />
            <div className="item__main">
              <div>
                {t('Trip · {destination}', { destination: trip.destination })}
                {trip.country ? ` (${trip.country})` : ''}
              </div>
              <div className="mono item__meta">
                {fmtLocal(trip.start_local)} – {fmtLocal(trip.end_local)} · {tn(trip.periods.length, '{n} PERIOD', '{n} PERIODS')}
                {trip.nights_flat ? ` · ${tn(trip.nights_flat, '{n} NIGHT', '{n} NIGHTS')}` : ''}
              </div>
              {trip.rate_problem && <div className="mono item__error" role="alert">{said(trip.rate_problem)}</div>}
            </div>
            <div className="item__amount mono">{fmtEur(trip.total_cents)}</div>
            <button type="button" className="rowbtn rowbtn--danger mono" onClick={() => remove(t('Delete this trip?'), () => api.deleteTrip(trip.id))}>
              ×
            </button>
          </label>
        ))}
        {mileage.map((m) => (
          <label key={`m${m.id}`} className="item">
            <input type="checkbox" checked={chosen.has(`mileage:${m.id}`)} onChange={() => toggle(`mileage:${m.id}`)} />
            <div className="item__main">
              <div>
                {t('Drive · {from} – {to}', { from: m.from_place, to: m.to_place })}
              </div>
              <div className="mono item__meta">
                {fmtDate(m.travel_date)} · {fmtKm(m.km_tenths)}
                {m.passengers ? ` · +${m.passengers}` : ''}
              </div>
              {m.rate_problem && <div className="mono item__error" role="alert">{said(m.rate_problem)}</div>}
            </div>
            <div className="item__amount mono">{fmtEur(m.amount_cents)}</div>
            <button type="button" className="rowbtn rowbtn--danger mono" onClick={() => remove(t('Delete this drive?'), () => api.deleteMileage(m.id))}>
              ×
            </button>
          </label>
        ))}
        {receipts.map((r) => (
          <label key={`r${r.id}`} className="item">
            <input type="checkbox" checked={chosen.has(`receipt:${r.id}`)} onChange={() => toggle(`receipt:${r.id}`)} />
            <div className="item__main">
              <div>
                {r.merchant} · {CATEGORY_LABEL[r.category]}
              </div>
              <div className="mono item__meta">
                {fmtDate(r.receipt_date)}
                {r.source === 'rksv' ? ` · ${t('TILL CODE')}` : ''}
                {r.paid_by === 'company' ? ` · ${t('COMPANY CARD')}` : ''}
                {r.file && (
                  <>
                    {' · '}
                    <a href={receiptFileUrl(r.id)} target="_blank" rel="noreferrer">
                      {t('PICTURE ↗')}
                    </a>
                  </>
                )}
              </div>
              {r.file_missing && <div className="mono item__error" role="alert">{t('NEEDS ITS PICTURE')}</div>}
            </div>
            <div className="item__amount mono">{r.paid_by === 'company' ? <s>{fmtEur(r.gross_cents)}</s> : fmtEur(r.gross_cents)}</div>
            <button type="button" className="rowbtn rowbtn--danger mono" onClick={() => remove(t('Delete this receipt?'), () => api.deleteReceipt(r.id))}>
              ×
            </button>
          </label>
        ))}
      </div>

      {all.size > 0 && (
        <div className="claimbar">
          <input aria-label={t('Title (optional)')} className="field__input" placeholder={t('Title, e.g. Linz workshop (optional)')} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} />
          <div className="claimbar__total mono">{fmtEur(total)}</div>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || chosen.size === 0 || blocked.length > 0 || !online}
            title={blocked[0] ?? (online ? undefined : t('Claims are submitted online'))}
            onClick={() =>
              void act(
                () => api.submitClaim({ trip_ids: ids('trip'), mileage_ids: ids('mileage'), receipt_ids: ids('receipt'), title: title || null, client_id: newClientId() }),
                t('Claim submitted'),
              )
            }
          >
            {t('SUBMIT {count} AS A CLAIM', { count: chosen.size })}
          </button>
        </div>
      )}
      {blocked.length > 0 && <div className="lockbar mono">{blocked[0]}</div>}
      {error && <div className="resource__error mono" role="alert">{error}</div>}
    </div>
  );
}
