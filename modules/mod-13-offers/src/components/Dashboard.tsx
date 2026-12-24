import { useCallback, useEffect, useState } from 'react';
import type { DashboardStats, OfferRow } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDate, fmtEur } from '../format';
import { StatusBadge } from './StatusBadge';
import { t } from '../i18n';

interface Props {
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}

export function Dashboard({ onOpen, onAuthLost }: Props) {
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [recent, setRecent] = useState<OfferRow[]>([]);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [s, list] = await Promise.all([api.stats(), api.offers(new URLSearchParams({ limit: '8' }))]);
      setStats(s);
      setRecent(list.offers);
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load dashboard'));
    }
  }, [onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) return <div className="resource__error mono" role="alert">{error}</div>;
  if (!stats) return <div className="boot mono">{t('LOADING…')}</div>;

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ OFF.00 · OVERVIEW')}</div>
          <h1 className="resource__title">{t('Dashboard')}</h1>
          <p className="resource__desc">{t('Pipeline figures for {period} — all values derived from the offer lines.', { period: stats.period })}</p>
        </div>
      </div>

      <div className="stat-row">
        <div className="stat stat--total">
          <div className="stat__label mono">{t('OPEN (SENT)')}</div>
          <div className="stat__value">{fmtEur(stats.open_value_cents)}</div>
          <div className="stat__sub mono">{t('{open_count} OFFERS AWAITING A DECISION', { open_count: stats.open_count })}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('ACCEPTED')}</div>
          <div className="stat__value">{fmtEur(stats.accepted_value_cents)}</div>
          <div className="stat__sub mono">{t('{accepted_count} WON', { accepted_count: stats.accepted_count })}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('REJECTED')}</div>
          <div className="stat__value">{fmtEur(stats.rejected_value_cents)}</div>
          <div className="stat__sub mono">{t('{rejected_count} LOST', { rejected_count: stats.rejected_count })}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('EXPIRED')}</div>
          <div className="stat__value">{fmtEur(stats.expired_value_cents)}</div>
          <div className="stat__sub mono">{t('{expired_count} LAPSED', { expired_count: stats.expired_count })}</div>
        </div>
        <div className="stat">
          <div className="stat__label mono">{t('WIN RATE')}</div>
          <div className="stat__value">{stats.win_rate_pct}%</div>
          <div className="stat__sub mono">{t('OF DECIDED OFFERS')}</div>
        </div>
      </div>

      <div className="section-title mono">{t('RECENT OFFERS')}</div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('NUMBER')}</th>
              <th className="mono">{t('TITLE')}</th>
              <th className="mono">{t('CUSTOMER')}</th>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono">{t('VALID UNTIL')}</th>
              <th className="mono" style={{ textAlign: 'right' }}>{t('GROSS')}</th>
            </tr>
          </thead>
          <tbody>
            {recent.map((o) => (
              <tr
                key={o.id}
                className={o.expired ? 'is-expired' : ''}
                onClick={() => onOpen(o.id)}
                style={{ cursor: 'pointer' }}
              >
                <td className="mono"><button type="button" className="linklike">{o.number ?? t('DRAFT #{id}', { id: o.id })}</button></td>
                <td>{o.title}</td>
                <td>{o.customer_name}</td>
                <td>
                  <StatusBadge status={o.status} />
                </td>
                <td className="mono table__id">{o.valid_until ? fmtDate(o.valid_until) : '—'}</td>
                <td className="table__num mono" style={{ textAlign: 'right' }}>{fmtEur(o.gross_cents)}</td>
              </tr>
            ))}
            {recent.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={6}>
                  {t('NO OFFERS YET')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
