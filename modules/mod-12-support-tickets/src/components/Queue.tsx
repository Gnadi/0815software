import { useCallback, useEffect, useState } from 'react';
import type { Agent, SlaLeg, TicketRow } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtRelative } from '../format';
import { PriorityBadge, SlaBadge, StatusBadge } from './Badges';
import { Pager } from './Pager';
import { t } from '../i18n';

const PAGE_SIZE = 50;

interface Props {
  /** From the address: only tickets in this state. */
  initialStatus?: string;
  agents: Agent[];
  onOpen: (ref: string) => void;
  onAuthLost: () => void;
}

const STATUS_FILTERS = ['', 'new', 'open', 'pending', 'resolved', 'closed'];
const PRIORITY_FILTERS = ['', 'urgent', 'high', 'normal', 'low'];

function SlaLegCell({ tag, leg }: { tag: string; leg: SlaLeg }) {
  return (
    <div className="sla-cell__leg">
      <span className="sla-cell__tag">{tag}</span>
      <SlaBadge leg={leg} />
      <span className="sla-cell__when">
        {leg.met_at ? '' : leg.state === 'breached' ? fmtRelative(leg.due_at) : t('due {due_at}', { due_at: fmtRelative(leg.due_at) })}
      </span>
    </div>
  );
}

export function Queue({ initialStatus = '', agents, onOpen, onAuthLost }: Props) {
  const [rows, setRows] = useState<TicketRow[] | null>(null);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState(initialStatus);
  const [priority, setPriority] = useState('');
  const [assignee, setAssignee] = useState('');
  const [error, setError] = useState('');

  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);

  const load = useCallback(async (signal: AbortSignal) => {
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (search.trim()) params.set('search', search.trim());
      if (status) params.set('status', status);
      if (priority) params.set('priority', priority);
      if (assignee) params.set('assignee', assignee);
      const page = await api.tickets(params, signal);
      if (signal.aborted) return;
      setRows(page.tickets);
      setTotal(page.total);
      setError('');
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load the queue'));
    }
  }, [search, status, priority, assignee, onAuthLost, offset]);

  // A new search or filter starts again at the first page.
  useEffect(() => setOffset(0), [search, status, priority, assignee]);

  useEffect(() => {
    // Debounced, and the previous request aborted, so a fast typist neither
    // fires a query per keystroke nor sees an older answer land last.
    const controller = new AbortController();
    const t = setTimeout(() => void load(controller.signal), 300);
    return () => {
      clearTimeout(t);
      controller.abort();
    };
  }, [load]);

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ SUP.01 · INBOUND QUEUE')}</div>
          <h1 className="resource__title">{t('Queue')}</h1>
          <p className="resource__desc">
            {t('new → open → pending → resolved → closed. Every change is an append-only event; SLA state is derived at read time from the clock and the SLA policy.')}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search ref, subject, requester')}
          className="field__input toolbar__search"
          placeholder={t('Search ref, subject, requester…')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select aria-label={t('Status')} className="field__input toolbar__filter" value={status} onChange={(e) => setStatus(e.target.value)}>
          {STATUS_FILTERS.map((s) => (
            <option key={s} value={s}>
              {s ? s.toUpperCase() : t('ALL STATUS')}
            </option>
          ))}
        </select>
        <select aria-label={t('Priority')} className="field__input toolbar__filter" value={priority} onChange={(e) => setPriority(e.target.value)}>
          {PRIORITY_FILTERS.map((p) => (
            <option key={p} value={p}>
              {p ? p.toUpperCase() : t('ALL PRIORITY')}
            </option>
          ))}
        </select>
        <select aria-label={t('Assignee')} className="field__input toolbar__filter" value={assignee} onChange={(e) => setAssignee(e.target.value)}>
          <option value="">{t('ALL ASSIGNEES')}</option>
          <option value="unassigned">{t('UNASSIGNED')}</option>
          {agents.map((a) => (
            <option key={a.id} value={String(a.id)}>
              {a.name}
            </option>
          ))}
        </select>
        <span className="toolbar__count mono">{rows ? t('{total} TICKETS', { total }) : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('REF')}</th>
              <th className="mono">{t('SUBJECT')}</th>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono">{t('PRIORITY')}</th>
              <th className="mono">{t('ASSIGNEE')}</th>
              <th className="mono">{t('SLA')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((t) => (
              <tr key={t.ref}>
                <td className="mono">
                  <button className="linklike mono" onClick={() => onOpen(t.ref)}>
                    {t.ref}
                  </button>
                </td>
                <td className="table__subject" title={t.subject}>
                  {t.subject}
                  <div className="table__id mono">{t.requester_name}</div>
                </td>
                <td>
                  <StatusBadge status={t.status} />
                </td>
                <td>
                  <PriorityBadge priority={t.priority} />
                </td>
                <td className="table__id">{t.assignee_name ?? '—'}</td>
                <td>
                  <div className="sla-cell">
                    <SlaLegCell tag="FR" leg={t.sla.first_response} />
                    <SlaLegCell tag={t('RES')} leg={t.sla.resolution} />
                  </div>
                </td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={6}>
                  {t('NO TICKETS MATCH')}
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
