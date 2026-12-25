import { useCallback, useEffect, useState } from 'react';
import type { Ledger } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDate, fmtEur } from '../format';
import { t } from '../i18n';

interface Props {
  id: number;
  onBack: () => void;
  onOpenInvoice: (id: number) => void;
  onAuthLost: () => void;
}

const TYPE_LABELS = { invoice: t('INVOICE'), cancellation: t('CANCELLATION'), credit_note: t('CREDIT NOTE'), payment: t('PAYMENT'), payment_reversal: t('PAYMENT TAKEN BACK') } as const;

export function CustomerLedger({ id, onBack, onOpenInvoice, onAuthLost }: Props) {
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setLedger(await api.customerLedger(id));
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load ledger'));
    }
  }, [id, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) return <div className="resource__error mono" role="alert">{error}</div>;
  if (!ledger) return <div className="boot mono">{t('LOADING…')}</div>;

  const { customer } = ledger;

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← ALL CUSTOMERS')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.02 · STATEMENT')}</div>
          <h1 className="resource__title">{customer.name}</h1>
          <p className="resource__desc">
            {[customer.vat_id, customer.email, customer.address?.split('\n').join(', ')]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
      </div>

      <div className="stat-row">
        <div className="stat">
          <div className="stat__label mono">{t('INVOICED')}</div>
          <div className="stat__value">{fmtEur(ledger.invoiced_cents)}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('PAID')}</div>
          <div className="stat__value">{fmtEur(ledger.paid_cents)}</div>
        </div>
        <div className="stat stat--total">
          <div className="stat__label mono">{t('OPEN BALANCE')}</div>
          <div className="stat__value">{fmtEur(ledger.balance_cents)}</div>
        </div>
      </div>

      <div className="section-title mono">{t('STATEMENT · CHRONOLOGICAL, RUNNING BALANCE')}</div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('DATE')}</th>
              <th className="mono">{t('TYPE')}</th>
              <th className="mono">{t('INVOICE')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('AMOUNT')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('BALANCE')}</th>
            </tr>
          </thead>
          <tbody>
            {ledger.entries.map((entry, i) => (
              <tr key={i}>
                <td className="mono table__id">{fmtDate(entry.date)}</td>
                <td>
                  <span className={`movetype mono movetype--${entry.type}`}>{TYPE_LABELS[entry.type]}</span>
                </td>
                <td className="mono">
                  <button className="linklike mono" onClick={() => onOpenInvoice(entry.invoice_id)}>
                    {entry.number}
                  </button>
                </td>
                <td
                  className={`table__num mono ${entry.amount_cents < 0 ? 'qty-neg' : 'qty-pos'}`}
                  style={{ textAlign: 'right' }}
                >
                  {fmtEur(entry.amount_cents)}
                </td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>
                  {fmtEur(entry.balance_cents)}
                </td>
              </tr>
            ))}
            {ledger.entries.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={5}>
                  {t('NO FINALIZED INVOICES YET')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
