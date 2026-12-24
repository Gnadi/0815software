import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { AppConfig, ApplicationRow } from '../../shared/types';
import { api, ApiError, EXPORT_URL, type ProgramOption } from '../api';
import { Pager, useDebounced, usePagedList, type PageRequest } from '../paging';
import { eurosToCents, fmtEur } from '../format';
import { StatusBadge } from './Badges';
import { Can } from '../access';
import { Draft } from '../unsaved';
import { t } from '../i18n';

interface Props {
  config: AppConfig;
  /** From the address: only applications in this state. */
  initialStatus?: string;
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}

export function ApplicationsView({ config, initialStatus = '', onOpen, onAuthLost }: Props) {
  const [programs, setPrograms] = useState<ProgramOption[]>([]);
  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim());
  const [status, setStatus] = useState(initialStatus);
  const [programId, setProgramId] = useState('');
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ program_id: '', title: '', eligible: '', requested: '', reference: '', notes: '' });
  const [busy, setBusy] = useState(false);

  const loadPrograms = useCallback(async () => {
    try {
      const { programs: ps } = await api.programOptions();
      setPrograms(ps);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
    }
  }, [onAuthLost]);

  const params = new URLSearchParams();
  if (query) params.set('search', query);
  if (status) params.set('status', status);
  if (programId) params.set('program_id', programId);
  const filterKey = params.toString();
  const fetchPage = useCallback(
    async (page: PageRequest, signal: AbortSignal) => {
      const data = await api.applications(new URLSearchParams(filterKey), page, signal);
      setError('');
      return { items: data.applications, total: data.total };
    },
    [filterKey],
  );
  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load applications'));
    },
    [onAuthLost],
  );
  const page = usePagedList<ApplicationRow>(fetchPage, filterKey, onError);
  const rows = page.items;

  useEffect(() => {
    void loadPrograms();
  }, [loadPrograms]);


  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const eligible = eurosToCents(form.eligible);
      const requested = eurosToCents(form.requested);
      if (eligible === null || requested === null) throw new ApiError(422, t('Amounts must look like 100000 or 100000.00'));
      const created = await api.createApplication({
        program_id: Number(form.program_id),
        title: form.title,
        eligible_costs_cents: eligible,
        requested_amount_cents: requested,
        reference: form.reference || null,
        notes: form.notes || null,
      });
      setForm({ program_id: '', title: '', eligible: '', requested: '', reference: '', notes: '' });
      setShowForm(false);
      onOpen(created.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('Failed to create the application'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ SUB.03 · APPLICATIONS')}</div>
          <h1 className="resource__title">{t('Applications')}</h1>
          <p className="resource__desc">
            {t('Our applications to funding programs. Requested may not exceed eligible costs × the program\'s funding rate. Once approved, tranches and reporting obligations open up.')}
          </p>
        </div>
        <div className="resource__actions">
          <a className="btn btn--ghost" href={EXPORT_URL}>
            {t('EXPORT CSV ↓')}
          </a>
          <Can>
            <button className="btn btn--primary" onClick={() => setShowForm((s) => !s)}>
              {showForm ? t('CLOSE') : t('NEW APPLICATION +')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      {showForm && (
        <Draft>
          <form className="form" onSubmit={(e) => void create(e)}>
            <div className="form__grid">
              <label className="field">
                <span className="field__label mono">{t('PROGRAM')}</span>
                <select className="field__input" value={form.program_id} onChange={(e) => setForm({ ...form, program_id: e.target.value })} required>
                  <option value="">{t('Select an open program…')}</option>
                  {programs.map((p) => (
                    <option key={p.id} value={String(p.id)}>
                      {t('{name} · {funding_rate}% · max {max_grant_cents}', { name: p.name, funding_rate: p.funding_rate, max_grant_cents: fmtEur(p.max_grant_cents) })}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="field__label mono">{t('PROJECT TITLE')}</span>
                <input className="field__input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} required />
              </label>
              <label className="field">
                <span className="field__label mono">{t('ELIGIBLE COSTS (EUR)')}</span>
                <input className="field__input" value={form.eligible} onChange={(e) => setForm({ ...form, eligible: e.target.value })} placeholder="100000.00" required />
              </label>
              <label className="field">
                <span className="field__label mono">{t('REQUESTED AMOUNT (EUR)')}</span>
                <input className="field__input" value={form.requested} onChange={(e) => setForm({ ...form, requested: e.target.value })} placeholder="40000.00" required />
              </label>
              <label className="field">
                <span className="field__label mono">{t('CASE / REFERENCE NO.')}</span>
                <input className="field__input" value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} />
              </label>
            </div>
            <label className="field">
              <span className="field__label mono">{t('NOTES')}</span>
              <textarea className="field__input" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
            </label>
            <div className="form__hint mono">{t('The requested amount is checked against the funding cap on save (422 if it exceeds it).')}</div>
            <div className="form__actions">
              <button className="btn btn--primary" type="submit" disabled={busy}>
                {busy ? t('SAVING…') : t('CREATE DRAFT →')}
              </button>
            </div>
          </form>
        </Draft>
      )}

      <div className="toolbar">
        <input aria-label={t('Search ref, title, reference')} className="field__input toolbar__search" placeholder={t('Search ref, title, reference…')} value={search} onChange={(e) => setSearch(e.target.value)} />
        <select aria-label={t('Status')} className="field__input toolbar__filter" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">{t('ALL STATUS')}</option>
          {config.statuses.map((s) => (
            <option key={s} value={s}>
              {s.replace('_', ' ').toUpperCase()}
            </option>
          ))}
        </select>
        <select aria-label={t('Program')} className="field__input toolbar__filter" value={programId} onChange={(e) => setProgramId(e.target.value)}>
          <option value="">{t('ALL PROGRAMS')}</option>
          {programs.map((p) => (
            <option key={p.id} value={String(p.id)}>
              {p.name}
            </option>
          ))}
        </select>
        <span className="toolbar__count mono">{rows ? t('{total} APPLICATIONS', { total: page.total }) : ''}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="mono">{t('REF')}</th>
              <th className="mono">{t('TITLE')}</th>
              <th className="mono">{t('PROGRAM')}</th>
              <th className="mono">{t('STATUS')}</th>
              <th className="mono num">{t('REQUESTED')}</th>
              <th className="mono num">{t('APPROVED')}</th>
              <th className="mono num">{t('DISBURSED')}</th>
              <th className="mono num">{t('REMAINING')}</th>
            </tr>
          </thead>
          <tbody>
            {rows?.map((a) => (
              <tr key={a.id}>
                <td className="mono">
                  <button className="linklike mono" onClick={() => onOpen(a.id)}>
                    {a.ref}
                  </button>
                </td>
                <td className="table__title" title={a.title}>
                  {a.title}
                </td>
                <td className="table__id">{a.program_name}</td>
                <td>
                  <StatusBadge status={a.status} />
                </td>
                <td className="num mono">{fmtEur(a.requested_amount_cents)}</td>
                <td className="num mono">{a.granted_cents === null ? '—' : fmtEur(a.granted_cents)}</td>
                <td className="num mono">{a.approved_amount_cents === null ? '—' : fmtEur(a.disbursed_cents)}</td>
                <td className="num mono">{a.remaining_cents === null ? '—' : fmtEur(a.remaining_cents)}</td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={8}>
                  {t('NO APPLICATIONS MATCH')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <Pager offset={page.offset} total={page.total} onChange={page.setOffset} />
    </div>
  );
}
