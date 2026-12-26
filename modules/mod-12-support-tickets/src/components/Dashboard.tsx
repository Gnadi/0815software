import { useCallback, useEffect, useState } from 'react';
import type { AppConfig, Dashboard as DashboardData } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDateTime, statusLabel } from '../format';
import { PriorityBadge } from './Badges';
import { t, tn } from '../i18n';

interface Props {
  config: AppConfig;
  onAuthLost: () => void;
}

export function Dashboard({ config, onAuthLost }: Props) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setData(await api.dashboard());
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load the dashboard'));
    }
  }, [onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ SUP.02 · SLA DASHBOARD')}</div>
          <h1 className="resource__title">{t('SLA dashboard')}</h1>
          <p className="resource__desc">
            {t('Everything here is derived: a ticket is counted as breached when its first-response or resolution leg is past due, and at-risk once {at_risk_minutes} minutes of its clock are left. Resolved and closed tickets are excluded. A ticket waiting on the requester counts as paused when the policy stops the clock for it.', { at_risk_minutes: config.at_risk_minutes })}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      {data && (
        <>
          <div className="stat-row">
            <div className="stat">
              <div className="stat__label mono">{t('OPEN WORK')}</div>
              <div className="stat__value">{data.totals.open}</div>
            </div>
            <div className="stat stat--alert">
              <div className="stat__label mono">{t('BREACHED')}</div>
              <div className="stat__value">{data.totals.breached}</div>
            </div>
            <div className="stat stat--warn">
              <div className="stat__label mono">{t('AT RISK')}</div>
              <div className="stat__value">{data.totals.at_risk}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">{t('UNASSIGNED')}</div>
              <div className="stat__value">{data.totals.unassigned}</div>
            </div>
            <div className="stat">
              <div className="stat__label mono">{t('WAITING ON REQUESTER')}</div>
              <div className="stat__value">{data.totals.paused}</div>
            </div>
          </div>

          <div className="section-title mono">{t('BY PRIORITY')}</div>
          <div className="grid-cards">
            {data.by_priority.map((b) => (
              <div className="pcard" key={b.priority}>
                <div className="pcard__head">
                  <PriorityBadge priority={b.priority} />
                  <span className="pcard__count mono">{t('{open} OPEN', { open: b.open })}</span>
                </div>
                <div className="pcard__legs">
                  <div className="pcard__leg">
                    <span className={`pcard__leg-val ${b.breached > 0 ? 'is-breached' : ''}`}>{b.breached}</span>
                    <span className="pcard__leg-label mono">{t('BREACHED')}</span>
                  </div>
                  <div className="pcard__leg">
                    <span className={`pcard__leg-val ${b.at_risk > 0 ? 'is-risk' : ''}`}>{b.at_risk}</span>
                    <span className="pcard__leg-label mono">{t('AT RISK')}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className="section-title mono">{tn(data.csat.count, 'SATISFACTION · {n} RATING', 'SATISFACTION · {n} RATINGS')}</div>
          {data.csat.count === 0 ? (
            <p className="resource__desc">{t('No ratings yet. Switch them on in Settings; requesters rate a resolved ticket on its status page.')}</p>
          ) : (
            <>
              <div className="stat-row">
                <div className={`stat ${data.csat.csat_percent !== null && data.csat.csat_percent < 70 ? 'stat--warn' : ''}`}>
                  <div className="stat__label mono">{t('CSAT · 4–5 STARS')}</div>
                  <div className="stat__value">{data.csat.csat_percent}%</div>
                </div>
                <div className="stat">
                  <div className="stat__label mono">{t('AVERAGE')}</div>
                  <div className="stat__value">{data.csat.average?.toFixed(2)}</div>
                </div>
                {(['5', '4', '3', '2', '1'] as const).map((n) => (
                  <div className="stat" key={n}>
                    <div className="stat__label mono">{'★'.repeat(Number(n))}</div>
                    <div className="stat__value">{data.csat.distribution[n]}</div>
                  </div>
                ))}
              </div>
              {data.csat.recent.some((r) => r.comment) && (
                <div className="thread">
                  {data.csat.recent
                    .filter((r) => r.comment)
                    .map((r) => (
                      <div className="event" key={r.id}>
                        <div className="event__meta">
                          <span className="event__when mono">{fmtDateTime(r.created_at)}</span>
                          <span className="event__actor mono">
                            {r.ref} · {'★'.repeat(r.score)}
                          </span>
                        </div>
                        <div className="event__body">
                          <div className="comment comment--requester">{r.comment}</div>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </>
          )}

          <div className="section-title mono">{t('BY STATUS')}</div>
          <div className="stat-row">
            {config.statuses.map((s) => (
              <div className="stat" key={s}>
                <div className="stat__label mono">{statusLabel(s)}</div>
                <div className="stat__value">{data.by_status[s] ?? 0}</div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
