import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatBytes, type Disposal, type DueDocument, type RetentionClass } from '../../shared/types';
import { api, ApiError, errorText } from '../api';
import { formatDate, formatDateTime } from '../format';
import { said, t, tn, verbatim } from '../i18n';

interface Props {
  onOpenDocument: (id: number) => void;
  onAuthLost: () => void;
}

type Preset = { name: string; years: number; basis: string };

/**
 * Retention for administrators: the classes and the law behind them, the
 * documents whose period has ended, and the record of what was destroyed.
 * Disposal happens here, one document at a time, confirmed — never on its own.
 */
export function RetentionView({ onOpenDocument, onAuthLost }: Props) {
  const [classes, setClasses] = useState<RetentionClass[]>([]);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [due, setDue] = useState<DueDocument[]>([]);
  const [disposals, setDisposals] = useState<Disposal[]>([]);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const [c, d, x] = await Promise.all([api.retentionClasses(), api.due(), api.disposals()]);
      setClasses(c.classes);
      setPresets(c.presets);
      setDue(d.documents);
      setDisposals(x.disposals);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(errorText(err, t('Failed to load')));
    }
  }, [onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<unknown>) {
    setError('');
    try {
      await action();
      await load();
    } catch (err) {
      setError(errorText(err, t('Failed')));
    }
  }

  async function dispose(d: DueDocument) {
    const word = t('DISPOSE');
    const typed = window.prompt(
      tn(
        d.version_count,
        'Dispose of "{title}" ({matter_key})?\n\n{n} version and its files are destroyed for good. Kept until {retention_end} under {class_name}.\n\nType {word} to confirm.',
        'Dispose of "{title}" ({matter_key})?\n\nAll {n} versions and their files are destroyed for good. Kept until {retention_end} under {class_name}.\n\nType {word} to confirm.',
        { title: d.title, matter_key: d.matter_key, retention_end: formatDate(d.retention_end), class_name: d.class_name, word },
      ),
    );
    if (typed !== word) return;
    await run(() => api.dispose(d.id));
  }

  // A preset is offered, and becomes a class, in the words its reader sees; one
  // taken over in English (the seed) is recognised all the same.
  const missing = presets
    .filter((p) => !classes.some((c) => c.name === p.name || c.name === said(p.name)))
    .map((p) => ({ ...p, name: said(p.name), basis: said(p.basis) }));

  return (
    <>
      <div className="page__head">
        <div className="page__eyebrow mono">{verbatim('MOD-09')} · {t('ADMINISTRATION')}</div>
        <h1 className="page__title">{t('Retention')}</h1>
        <p className="page__desc">
          {t('How long documents must be kept, and disposing of them once that has passed. A period starts at the end of the calendar year of the document\'s date (BAO § 132, UGB § 212, HGB § 257, AO § 147). A legal hold keeps a document whatever the date says. Nothing is disposed of automatically.')}
        </p>
      </div>

      {error && <div className="page__error mono" role="alert">{error}</div>}

      <h2 className="detail__heading mono">{t('DUE FOR DISPOSAL ({count})', { count: due.length })}</h2>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Document')}</th>
              <th>{t('Class')}</th>
              <th>{t('Dated')}</th>
              <th>{t('Kept until')}</th>
              <th className="table__num">{t('Versions')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {due.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={6}>
                  {t('NOTHING IS DUE')}
                </td>
              </tr>
            )}
            {due.map((d) => (
              <tr key={d.id}>
                <td>
                  {d.deleted ? d.title : <button className="linklike" onClick={() => onOpenDocument(d.id)}>{d.title}</button>}
                  <div className="detail__hint">
                    {d.matter_key}
                    {d.deleted && ` · ${d.deleted_by_name ? t('deleted by {name}, bytes still kept', { name: d.deleted_by_name }) : t('deleted, bytes still kept')}`}
                  </div>
                </td>
                <td className="table__wrap">
                  {d.class_name}
                  <div className="detail__hint">{d.basis}</div>
                </td>
                <td className="mono">{formatDate(d.document_date)}</td>
                <td className="mono">{formatDate(d.retention_end)}</td>
                <td className="table__num">
                  {d.version_count} · {formatBytes(d.size_bytes)}
                </td>
                <td>
                  <button className="btn btn--danger" onClick={() => void dispose(d)}>
                    {t('DISPOSE')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2 className="detail__heading mono">{t('CLASSES ({count})', { count: classes.length })}</h2>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Name')}</th>
              <th className="table__num">{t('Years')}</th>
              <th>{t('Legal basis')}</th>
              <th className="table__num">{t('Documents')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {classes.map((c) => (
              <ClassRow key={c.id} cls={c} onSave={(input) => run(() => api.updateRetentionClass(c.id, input))} onDelete={() => run(() => api.deleteRetentionClass(c.id))} />
            ))}
          </tbody>
        </table>
      </div>
      <NewClass onCreate={(input) => run(() => api.createRetentionClass(input))} />
      {missing.length > 0 && (
        <div className="card">
          <span className="field__label mono">{t('PRESETS — CHECK THEM AGAINST YOUR OWN OBLIGATIONS')}</span>
          {missing.map((p) => (
            <div key={p.name} className="formrow">
              <span className="field--grow">
                {t('{name} · {years} years', { name: p.name, years: p.years })}
                <div className="detail__hint">{p.basis}</div>
              </span>
              <button className="btn btn--ghost" onClick={() => void run(() => api.createRetentionClass(p))}>
                {t('ADD')}
              </button>
            </div>
          ))}
        </div>
      )}

      <h2 className="detail__heading mono">{t('DISPOSED ({count})', { count: disposals.length })}</h2>
      <div className="table-wrap">
        <table className="table table--tight">
          <thead>
            <tr>
              <th>{t('When')}</th>
              <th>{t('By')}</th>
              <th>{t('Document')}</th>
              <th>{t('Under')}</th>
              <th className="table__num">{t('Versions')}</th>
              <th>{t('Copies elsewhere')}</th>
            </tr>
          </thead>
          <tbody>
            {disposals.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={6}>
                  {t('NOTHING DISPOSED YET')}
                </td>
              </tr>
            )}
            {disposals.map((x) => (
              <tr key={x.id}>
                <td className="mono">{formatDateTime(x.disposed_at)}</td>
                <td>{x.disposed_by_name}</td>
                <td className="mono">
                  #{x.document_id} · {x.matter_key}
                </td>
                <td>
                  {t('{retention_class} · kept until {retention_end}', { retention_class: x.retention_class, retention_end: formatDate(x.retention_end) })}
                </td>
                <td className="table__num">
                  {x.versions} · {formatBytes(x.bytes)}
                </td>
                <td className="mono">
                  {Object.entries(x.mirrors)
                    .map(([k, v]) => `${COPY_OF[k] ?? k}: ${COPY_IS[v] ?? v}`)
                    .join(' · ') || '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// The copies PS-09 and PS-06 hold, and what became of them (server/mirror.ts).
const COPY_OF: Record<string, string> = { search: t('search'), files: t('files') };
const COPY_IS: Record<string, string> = { removed: t('removed'), failed: t('failed{#to delete}'), 'not configured': t('not configured') };

function ClassRow({ cls, onSave, onDelete }: { cls: RetentionClass; onSave: (input: Record<string, unknown>) => Promise<void>; onDelete: () => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(cls.name);
  const [years, setYears] = useState(String(cls.years));
  const [basis, setBasis] = useState(cls.basis);
  if (!editing) {
    return (
      <tr>
        <td>{cls.name}</td>
        <td className="table__num">{cls.years}</td>
        <td className="table__wrap">{cls.basis}</td>
        <td className="table__num">{cls.document_count}</td>
        <td className="table__actions">
          <button className="rowbtn" onClick={() => setEditing(true)}>
            {t('EDIT')}
          </button>
          {cls.document_count === 0 && (
            <button className="rowbtn" onClick={() => void onDelete()}>
              {t('DELETE')}
            </button>
          )}
        </td>
      </tr>
    );
  }
  return (
    <tr>
      <td>
        <input aria-label={t('Name')} className="field__input" value={name} onChange={(e) => setName(e.target.value)} />
      </td>
      <td>
        <input aria-label={t('Years')} className="field__input" type="number" min={1} max={100} value={years} onChange={(e) => setYears(e.target.value)} />
      </td>
      <td>
        <input aria-label={t('Legal basis')} className="field__input" value={basis} onChange={(e) => setBasis(e.target.value)} />
      </td>
      <td className="table__num">{cls.document_count}</td>
      <td className="table__actions">
        <button className="rowbtn" onClick={() => void onSave({ name, years: Number(years), basis }).then(() => setEditing(false))}>
          {t('SAVE')}
        </button>
        <button className="rowbtn" onClick={() => setEditing(false)}>
          {t('CANCEL')}
        </button>
      </td>
    </tr>
  );
}

function NewClass({ onCreate }: { onCreate: (input: Record<string, unknown>) => Promise<void> }) {
  const [name, setName] = useState('');
  const [years, setYears] = useState('');
  const [basis, setBasis] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    await onCreate({ name, years: Number(years), basis });
    setName('');
    setYears('');
    setBasis('');
  }
  return (
    <form className="card card--form formrow" onSubmit={(e) => void submit(e)}>
      <label className="field field--grow">
        <span className="field__label mono">{t('NEW CLASS')}</span>
        <input className="field__input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('e.g. Employment records')} />
      </label>
      <label className="field">
        <span className="field__label mono">{t('YEARS')}</span>
        <input className="field__input" type="number" min={1} max={100} value={years} onChange={(e) => setYears(e.target.value)} />
      </label>
      <label className="field field--grow">
        <span className="field__label mono">{t('LEGAL BASIS')}</span>
        <input className="field__input" value={basis} onChange={(e) => setBasis(e.target.value)} placeholder={t('the law that requires it')} />
      </label>
      <button className="btn btn--primary" type="submit" disabled={!name.trim() || !years}>
        {t('ADD')}
      </button>
    </form>
  );
}
