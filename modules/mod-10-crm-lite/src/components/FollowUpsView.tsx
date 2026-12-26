import { useCallback, useState } from 'react';
import type { FollowUp } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDate } from '../format';
import { ActivityBadge } from './ui';
import { Can } from '../access';
import { Pager, usePagedList, type PageRequest } from '../paging';
import { t } from '../i18n';

export function FollowUpsView({
  onOpenDeal,
  onOpenContact,
  onAuthLost,
}: {
  onOpenDeal: (id: number) => void;
  onOpenContact: (id: number) => void;
  onAuthLost: () => void;
}) {
  const [error, setError] = useState('');
  // Overdue across every page, not just this one — the server counts it.
  const [overdueCount, setOverdueCount] = useState(0);

  const fetchPage = useCallback(async (page: PageRequest, signal: AbortSignal) => {
    const data = await api.followups(page, signal);
    setOverdueCount(data.overdue);
    setError('');
    return { items: data.followups, total: data.total };
  }, []);
  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load follow-ups'));
    },
    [onAuthLost],
  );
  const page = usePagedList<FollowUp>(fetchPage, '', onError);
  const followups = page.items ?? [];
  const load = page.reload;

  async function markDone(id: number) {
    try {
      await api.setDone(id, true);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Action failed'));
    }
  }


  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('FOLLOW-UPS')}</div>
          <h1 className="resource__title">{t('Open follow-ups')}</h1>
          <p className="resource__desc">
            {t('Derived from activities with a due date that are not yet done. {n} overdue.', { n: overdueCount })}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="table-wrap">
        {followups.length === 0 && <div className="board__empty mono" style={{ padding: 40 }}>{t('NOTHING DUE — INBOX ZERO')}</div>}
        {followups.map((f) => (
          <div className="followup" key={f.id}>
            <span className={`followup__due mono ${f.overdue ? 'is-overdue' : ''}`}>
              {f.overdue ? t('OVERDUE {date}', { date: fmtDate(f.due_date) }) : fmtDate(f.due_date)}
            </span>
            <div className="followup__main">
              <div className="followup__subject">
                <ActivityBadge type={f.type} /> {f.subject}
              </div>
              <div className="followup__link mono">
                {f.deal_id && f.deal_title && (
                  <button className="linklike" onClick={() => onOpenDeal(f.deal_id!)}>
                    {f.deal_title}
                  </button>
                )}
                {f.deal_id && f.contact_id && ' · '}
                {f.contact_id && f.contact_name && (
                  <button className="linklike" onClick={() => onOpenContact(f.contact_id!)}>
                    {f.contact_name}
                  </button>
                )}
              </div>
            </div>
            <Can>
              <button className="rowbtn" onClick={() => void markDone(f.id)}>
                {t('MARK DONE')}
              </button>
            </Can>
          </div>
        ))}
      </div>
      <Pager offset={page.offset} total={page.total} onChange={page.setOffset} />
    </div>
  );
}
