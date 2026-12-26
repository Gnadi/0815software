import { useCallback, useEffect, useState } from 'react';
import type { ParamType, ParamValues, QueryResult, ReportParam } from '../../shared/types';
import { PARAM_TYPES } from '../../shared/types';
import { api, ApiError, errorText, type SourceSchema } from '../api';
import { cell, whole } from '../format';
import { DateValueInput, ParamForm, given } from './ParamForm';
import { PARAM_TYPE_LABELS } from '../labels';
import { t, tn, tx, verbatim } from '../i18n';

/** A parameter as the editor holds it: choices as one comma-separated line. */
interface DraftParam {
  name: string;
  label: string;
  type: ParamType;
  required: boolean;
  default: string;
  choices: string;
}

const toDraft = (p: ReportParam): DraftParam => ({ ...p, default: p.default ?? '', choices: p.choices.join(', ') });

const fromDraft = (d: DraftParam): ReportParam => ({
  name: d.name.trim(),
  label: d.label.trim() || d.name.trim(),
  type: d.type,
  required: d.required,
  default: d.default.trim() === '' ? null : d.default.trim(),
  choices: d.type === 'choice' ? d.choices.split(',').map((c) => c.trim()).filter(Boolean) : [],
});

/**
 * The `:names` the SQL seems to use — a convenience for the author; the
 * server reads the SQL properly (literals and comments aside) when saving.
 */
function namesIn(sql: string): string[] {
  const code = sql.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, ' ');
  return [...new Set([...code.matchAll(/(?<![A-Za-z0-9_$:]):([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]!))];
}

interface Props {
  id: number | null;
  onDone: (id: number | null) => void;
  onAuthLost: () => void;
}

export function ReportEditor({ id, onDone, onAuthLost }: Props) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [sql, setSql] = useState(verbatim('SELECT * FROM orders LIMIT 50'));
  const [params, setParams] = useState<DraftParam[]>([]);
  const [values, setValues] = useState<ParamValues>({});
  const [schema, setSchema] = useState<SourceSchema | null>(null);
  const [preview, setPreview] = useState<QueryResult | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setSchema(await api.source());
      if (id !== null) {
        const r = await api.report(id);
        setName(r.name);
        setDescription(r.description ?? '');
        setSql(r.sql);
        setParams(r.params.map(toDraft));
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError(err instanceof Error ? err.message : t('Failed to load'));
    }
  }, [id, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function runPreview() {
    setError('');
    try {
      setPreview(await api.preview(sql, params.map(fromDraft), given(values)));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setPreview(null);
      setError(errorText(err, t('Preview failed')));
    }
  }

  async function save() {
    setSaving(true);
    setError('');
    try {
      const report = { name, description, sql, params: params.map(fromDraft) };
      const saved = id === null ? await api.createReport(report) : await api.updateReport(id, report);
      onDone(saved.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError(errorText(err, t('Save failed')));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <button className="backlink mono" onClick={() => onDone(id)}>
        {t('← BACK')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{id === null ? t('NEW REPORT') : t('EDIT REPORT')}</div>
          <h1 className="resource__title">{id === null ? t('New report') : name || t('Edit report')}</h1>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="editor">
        <label className="field">
          <span className="field__label mono">{t('NAME')}</span>
          <input className="field__input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="field" style={{ marginTop: 14 }}>
          <span className="field__label mono">{t('DESCRIPTION')}</span>
          <input
            className="field__input"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <label className="field" style={{ marginTop: 14 }}>
          <span className="field__label mono">{t('SQL — SELECT ONLY')}</span>
          <textarea
            className="field__input sql-input"
            value={sql}
            onChange={(e) => setSql(e.target.value)}
            spellCheck={false}
          />
        </label>
        <p className="hint mono">
          {tx(
            'Read-only. Single statement, must start with SELECT or WITH. Row cap {count} rows. Parameters are written :name — e.g. {example} — and bound, never pasted into the SQL. An optional one is NULL when left empty: {optional}.',
            {
              count: whole(schema?.policy.max_rows ?? 10_000),
              example: verbatim('WHERE order_date BETWEEN :from AND :to'),
              optional: verbatim('(:region IS NULL OR region = :region)'),
            },
          )}
        </p>

        <ParamEditor sql={sql} params={params} onChange={setParams} />

        {schema && (
          <div className="schema">
            {schema.tables.map((s) => (
              <div className="schema__table" key={s.table}>
                <span className="schema__name">{s.table}</span> ({s.columns.join(', ')})
              </div>
            ))}
          </div>
        )}

        <div style={{ marginTop: 16 }}>
          <ParamForm params={params.filter((p) => p.name.trim() !== '').map(fromDraft)} values={values} onChange={setValues} />
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <button className="btn btn--ghost" onClick={() => void runPreview()}>
            {t('RUN PREVIEW')}
          </button>
        </div>

        {preview && (
          <>
            <div className="section-title mono">
              {tn(preview.rows.length, 'PREVIEW · {n} ROW · {ms}MS', 'PREVIEW · {n} ROWS · {ms}MS', { ms: preview.elapsed_ms })}
              {preview.truncated ? ` · ${t('TRUNCATED')}` : ''}
            </div>
            <ResultTable result={preview} />
          </>
        )}

        <div className="editor__actions">
          <button className="btn btn--ghost" onClick={() => onDone(id)}>
            {t('CANCEL')}
          </button>
          <button className="btn btn--primary" onClick={() => void save()} disabled={saving}>
            {saving ? t('SAVING…') : t('SAVE REPORT')}
          </button>
        </div>
      </div>
    </div>
  );
}

function ParamEditor({ sql, params, onChange }: { sql: string; params: DraftParam[]; onChange: (p: DraftParam[]) => void }) {
  const set = (i: number, patch: Partial<DraftParam>) => onChange(params.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const blank = (name = ''): DraftParam => ({ name, label: '', type: 'text', required: false, default: '', choices: '' });
  const undeclared = namesIn(sql).filter((n) => !params.some((p) => p.name.trim() === n));
  return (
    <div style={{ marginTop: 14 }}>
      <div className="section-title mono">{t('PARAMETERS · {count}', { count: params.length })}</div>
      {params.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{verbatim(':name')}</th>
                <th>{t('Label')}</th>
                <th>{t('Type')}</th>
                <th>{t('Required')}</th>
                <th>{t('Default')}</th>
                <th>{t('Choices')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {params.map((p, i) => (
                <tr key={i}>
                  <td>
                    <input aria-label={t('Parameter {number}: name', { number: i + 1 })} className="field__input mono" style={{ minWidth: 100 }} value={p.name} onChange={(e) => set(i, { name: e.target.value })} />
                  </td>
                  <td>
                    <input aria-label={t('Parameter {number}: label', { number: i + 1 })} className="field__input" style={{ minWidth: 100 }} value={p.label} placeholder={p.name} onChange={(e) => set(i, { label: e.target.value })} />
                  </td>
                  <td>
                    <select aria-label={t('Parameter {number}: type', { number: i + 1 })} className="field__input" style={{ minWidth: 100 }} value={p.type} onChange={(e) => set(i, { type: e.target.value as ParamType, default: '' })}>
                      {PARAM_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {PARAM_TYPE_LABELS[type]}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <input aria-label={t('Parameter {number}: required', { number: i + 1 })} type="checkbox" checked={p.required} onChange={(e) => set(i, { required: e.target.checked })} />
                  </td>
                  <td style={{ minWidth: 290 }}>
                    {p.type === 'date' ? (
                      <DateValueInput label={t('Parameter {number}: default', { number: i + 1 })} value={p.default} onChange={(v) => set(i, { default: v })} />
                    ) : p.type === 'choice' ? (
                      <select aria-label={t('Parameter {number}: default', { number: i + 1 })} className="field__input" value={p.default} onChange={(e) => set(i, { default: e.target.value })}>
                        <option value="">—</option>
                        {fromDraft(p).choices.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input aria-label={t('Parameter {number}: default', { number: i + 1 })} className="field__input" value={p.default} onChange={(e) => set(i, { default: e.target.value })} />
                    )}
                  </td>
                  <td>
                    {p.type === 'choice' ? (
                      <input aria-label={t('Parameter {number}: choices, separated by commas', { number: i + 1 })} className="field__input" style={{ minWidth: 140 }} placeholder={t('North, South, East')} value={p.choices} onChange={(e) => set(i, { choices: e.target.value })} />
                    ) : (
                      <span className="mono" style={{ color: 'var(--fg-mute)' }}>
                        —
                      </span>
                    )}
                  </td>
                  <td className="table__rowactions">
                    <button className="rowbtn rowbtn--danger" title={t('Remove')} aria-label={t('Remove :{name}', { name: p.name })} onClick={() => onChange(params.filter((_, j) => j !== i))}>
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="chips">
        <button className="chip" onClick={() => onChange([...params, blank()])}>
          {t('+ PARAMETER')}
        </button>
        {undeclared.map((n) => (
          <button key={n} className="chip" onClick={() => onChange([...params, blank(n)])}>
            {t('+ DECLARE :{name}', { name: n })}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ResultTable({ result }: { result: QueryResult }) {
  if (result.columns.length === 0) {
    return (
      <div className="table-wrap">
        <div className="table__empty mono">{t('NO COLUMNS')}</div>
      </div>
    );
  }
  return (
    <div className="table-wrap result-scroll">
      <table className="table">
        <thead>
          <tr>
            {result.columns.map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.rows.length === 0 ? (
            <tr>
              <td className="table__empty mono" colSpan={result.columns.length}>
                {t('NO ROWS')}
              </td>
            </tr>
          ) : (
            result.rows.slice(0, 500).map((row, i) => (
              <tr key={i}>
                {result.columns.map((c) => (
                  <td key={c} className={typeof row[c] === 'number' ? 'table__num' : ''}>
                    {cell(row[c])}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
