import { useCallback, useEffect, useRef, useState } from 'react';
import type { Aggregation, ExportFormat, ParamValues, PivotConfig, PivotResult, QueryResult, Report } from '../../shared/types';
import { AGGREGATIONS, CHART_KINDS, type ChartKind } from '../../shared/types';
import { api, ApiError, errorText, exportCsvUrl, exportXlsxUrl, missingRequired, runErrorText } from '../api';
import { useBusy } from '../busy';
import { pivotCell } from '../format';
import { ResultTable } from './ReportEditor';
import { ParamForm, describeValues, given } from './ParamForm';
import { Can } from '../access';
import { AlertsPanel } from './AlertsPanel';
import { AGGREGATION_LABELS, CHART_LABELS } from '../labels';
import { t, tn, verbatim } from '../i18n';

type Tab = 'preview' | 'pivot' | 'chart';
const TABS: Record<Tab, string> = { preview: t('preview{#tab}'), pivot: t('pivot{#tab}'), chart: t('chart{#tab}') };

interface Props {
  id: number;
  onBack: () => void;
  onEdit: (id: number) => void;
  onAuthLost: () => void;
}

export function ReportWorkspace({ id, onBack, onEdit, onAuthLost }: Props) {
  const [report, setReport] = useState<Report | null>(null);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [tab, setTab] = useState<Tab>('preview');
  const [error, setError] = useState('');
  const [runError, setRunError] = useState('');
  const [runMsg, setRunMsg] = useState('');
  const [format, setFormat] = useState<ExportFormat>('xlsx');
  // What the form says, and what the result on screen was run with.
  const [values, setValues] = useState<ParamValues>({});
  const [applied, setApplied] = useState<ParamValues>({});

  /** The newest run wins: the export goes out with `applied`, so an older result must not stand above it. */
  const latest = useRef(0);
  const run = useCallback(
    async (r: Report, v: ParamValues) => {
      const asked = ++latest.current;
      setRunError('');
      setApplied(v);
      if (missingRequired(r.params, v).length > 0) {
        setResult(null);
        return;
      }
      try {
        const found = await api.runReport(r.id, v);
        if (asked === latest.current) setResult(found);
      } catch (err) {
        if (asked !== latest.current) return;
        if (err instanceof ApiError && err.status === 401) return onAuthLost();
        setResult(null);
        setRunError(errorText(err, t('Failed to run report')));
      }
    },
    [onAuthLost],
  );

  const load = useCallback(async () => {
    setError('');
    try {
      const r = await api.report(id);
      setReport(r);
      await run(r, {});
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError(errorText(err, t('Failed to load report')));
    }
  }, [id, onAuthLost, run]);

  useEffect(() => {
    void load();
  }, [load]);

  const { busy, once } = useBusy();

  async function runNow() {
    setRunMsg('');
    try {
      const r = await api.runNow(id, format, applied);
      setRunMsg(
        r.status === 'ok'
          ? tn(r.row_count ?? 0, 'Export ok — {n} row → {file}', 'Export ok — {n} rows → {file}', { file: r.file_path })
          : t('Export failed: {error}', { error: runErrorText(r.error ?? '') }),
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setRunMsg(errorText(err, t('Run failed')));
    }
  }

  if (error) return <div className="resource__error mono" role="alert">{error}</div>;
  if (!report) return <div className="boot mono">{t('RUNNING…')}</div>;
  const missing = missingRequired(report.params, applied);

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← ALL REPORTS')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('REPORT #{id}', { id: report.id })}</div>
          <h1 className="resource__title">{report.name}</h1>
          {report.description && <p className="resource__desc">{report.description}</p>}
        </div>
        <div className="resource__actions">
          <Can level="manage">
            <button className="btn btn--ghost" onClick={() => onEdit(report.id)}>
              {t('EDIT SQL')}
            </button>
          </Can>
          <a className="btn btn--ghost" href={exportCsvUrl(report.id, applied)}>
            {verbatim('CSV')}
          </a>
          <a className="btn btn--ghost" href={exportXlsxUrl(report.id, applied)}>
            {verbatim('EXCEL')}
          </a>
          <Can>
            <select className="field__input" style={{ width: 90 }} value={format} onChange={(e) => setFormat(e.target.value as ExportFormat)} aria-label={t('Export format')}>
              <option value="xlsx">{verbatim('xlsx')}</option>
              <option value="csv">{verbatim('csv')}</option>
            </select>
            <button className="btn btn--primary" onClick={() => void once(runNow)} disabled={missing.length > 0 || busy}>
              {t('RUN EXPORT NOW')}
            </button>
          </Can>
        </div>
      </div>

      <ParamForm params={report.params} values={values} onChange={setValues}>
        <button className="btn btn--primary" onClick={() => void run(report, given(values))}>
          {t('RUN')}
        </button>
      </ParamForm>

      {runMsg && <div className="resource__error mono" role="alert" style={{ borderColor: 'var(--line-strong)', color: 'var(--fg-dim)' }}>{runMsg}</div>}

      {result && result.columns.length > 0 && <AlertsPanel reportId={report.id} columns={result.columns} />}

      <div className="tabs">
        {(Object.keys(TABS) as Tab[]).map((name) => (
          <button key={name} className={`tab ${tab === name ? 'is-active' : ''}`} onClick={() => setTab(name)}>
            {TABS[name]}
          </button>
        ))}
      </div>

      {runError && <div className="resource__error mono" role="alert">{runError}</div>}
      {!result && !runError && missing.length > 0 && (
        <div className="table-wrap">
          <div className="table__empty mono">
            {t('FILL IN {fields} AND RUN', { fields: missing.map((p) => p.label.toUpperCase()).join(', ') })}
          </div>
        </div>
      )}
      {result && tab === 'preview' && (
        <>
          <div className="section-title mono">
            {tn(result.rows.length, '{n} ROW · {ms}MS', '{n} ROWS · {ms}MS', { ms: result.elapsed_ms })}
            {result.truncated ? ` · ${t('ONLY THE FIRST ROWS — A PIVOT OR A DOWNLOAD TAKES ALL OF THEM')}` : ''}
          </div>
          <ResultTable result={result} />
        </>
      )}
      {result && tab === 'pivot' && <PivotBuilder reportId={report.id} result={result} values={applied} onAuthLost={onAuthLost} />}
      {result && tab === 'chart' && <ChartBuilder reportId={report.id} result={result} values={applied} onAuthLost={onAuthLost} />}
    </div>
  );
}

// ── Pivot builder ──────────────────────────────────────────────────────

function PivotBuilder({
  reportId,
  result,
  values,
  onAuthLost,
}: {
  reportId: number;
  result: QueryResult;
  values: ParamValues;
  onAuthLost: () => void;
}) {
  const cols = result.columns;
  const [row, setRow] = useState(cols[0] ?? '');
  const [col, setCol] = useState('');
  const [measure, setMeasure] = useState(cols[cols.length - 1] ?? '');
  const [aggregation, setAggregation] = useState<Aggregation>('sum');
  const [pivot, setPivot] = useState<PivotResult | null>(null);
  const [built, setBuilt] = useState<PivotConfig | null>(null);
  const [error, setError] = useState('');

  async function build() {
    setError('');
    try {
      const config: PivotConfig = {
        row,
        col: col || null,
        measure: aggregation === 'count' && !measure ? '*' : measure,
        aggregation,
      };
      setPivot(await api.pivot(reportId, config, values));
      setBuilt(config);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setPivot(null);
      setBuilt(null);
      setError(errorText(err, t('Pivot failed')));
    }
  }

  return (
    <div>
      <div className="builder">
        <label className="field">
          <span className="field__label mono">{t('ROW DIMENSION')}</span>
          <select className="field__input" value={row} onChange={(e) => setRow(e.target.value)}>
            {cols.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label mono">{t('COLUMN DIMENSION')}</span>
          <select className="field__input" value={col} onChange={(e) => setCol(e.target.value)}>
            <option value="">{t('(none)')}</option>
            {cols.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label mono">{t('MEASURE')}</span>
          <select className="field__input" value={measure} onChange={(e) => setMeasure(e.target.value)}>
            {aggregation === 'count' && <option value="*">{t('* (rows)')}</option>}
            {cols.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label mono">{t('AGGREGATION')}</span>
          <select
            className="field__input"
            value={aggregation}
            onChange={(e) => setAggregation(e.target.value as Aggregation)}
          >
            {AGGREGATIONS.map((a) => (
              <option key={a} value={a}>
                {AGGREGATION_LABELS[a]}
              </option>
            ))}
          </select>
        </label>
        <button className="btn btn--primary" onClick={() => void build()}>
          {t('BUILD PIVOT')}
        </button>
        {built && (
          <a className="btn btn--ghost" href={exportXlsxUrl(reportId, values, built)} title={t('The result and this pivot, as two sheets')}>
            {t('EXCEL WITH PIVOT')}
          </a>
        )}
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      {pivot && (
        <div className="table-wrap result-scroll">
          <table className="table pivot">
            <thead>
              <tr>
                <th className="pivot__corner pivot__rowhead">{row}</th>
                {pivot.columns.map((c) => (
                  <th key={c} className="table__num">
                    {pivot.flat ? t('Value') : c}
                  </th>
                ))}
                {!pivot.flat && <th className="table__num is-total">{t('Total')}</th>}
              </tr>
            </thead>
            <tbody>
              {pivot.rows.map((r) => (
                <tr key={r.key}>
                  <td className="pivot__rowhead">{r.key}</td>
                  {r.values.map((v, i) => (
                    <td key={i} className={`table__num ${v === null ? 'is-empty' : ''}`}>
                      {pivotCell(v)}
                    </td>
                  ))}
                  {!pivot.flat && <td className="table__num is-total">{pivotCell(r.total)}</td>}
                </tr>
              ))}
              <tr>
                <td className="pivot__rowhead is-total">{t('Total')}</td>
                {pivot.columnTotals.map((v, i) => (
                  <td key={i} className="table__num is-total">
                    {pivotCell(v)}
                  </td>
                ))}
                {!pivot.flat && <td className="table__num is-total">{pivotCell(pivot.grandTotal)}</td>}
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── Chart builder ──────────────────────────────────────────────────────

function ChartBuilder({
  reportId,
  result,
  values,
  onAuthLost,
}: {
  reportId: number;
  result: QueryResult;
  values: ParamValues;
  onAuthLost: () => void;
}) {
  const cols = result.columns;
  const [kind, setKind] = useState<ChartKind>('bar');
  const [x, setX] = useState(cols[0] ?? '');
  const [y, setY] = useState(cols[cols.length - 1] ?? '');
  const [series, setSeries] = useState('');
  const [stacked, setStacked] = useState(false);
  const [name, setName] = useState('');
  const [svg, setSvg] = useState('');
  const [embed, setEmbed] = useState('');
  const [error, setError] = useState('');
  // A pie's slices are the x column; it has no series to split by.
  const config = () => ({ kind, x_column: x, y_column: y, series_column: kind === 'pie' ? null : series || null, stacked: kind !== 'pie' && kind !== 'line' && series !== '' && stacked });

  async function preview() {
    setError('');
    setEmbed('');
    try {
      setSvg(await api.chartPreview(reportId, { ...config(), params: values }));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setSvg('');
      setError(errorText(err, t('Chart preview failed')));
    }
  }

  const { busy, once } = useBusy();

  async function save() {
    setError('');
    try {
      const chart = await api.createChart({
        report_id: reportId,
        name: name || t('{kind} of {column}', { kind: kind === 'pie' ? t('pie{#chart}') : CHART_LABELS[kind], column: y }),
        ...config(),
        params: values,
      });
      const e = await api.chartEmbed(chart.id);
      setEmbed(`${window.location.origin}${e.path}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError(errorText(err, t('Save failed')));
    }
  }

  return (
    <div>
      <div className="builder">
        <label className="field">
          <span className="field__label mono">{t('KIND')}</span>
          <select className="field__input" value={kind} onChange={(e) => setKind(e.target.value as ChartKind)}>
            {CHART_KINDS.map((k) => (
              <option key={k} value={k}>
                {CHART_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label mono">{t('X COLUMN')}</span>
          <select className="field__input" value={x} onChange={(e) => setX(e.target.value)}>
            {cols.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label mono">{t('Y COLUMN')}</span>
          <select className="field__input" value={y} onChange={(e) => setY(e.target.value)}>
            {cols.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        {kind !== 'pie' && (
          <label className="field">
            <span className="field__label mono">{t('SERIES (ONE LINE / BAR PER VALUE)')}</span>
            <select className="field__input" value={series} onChange={(e) => setSeries(e.target.value)}>
              <option value="">{t('(none)')}</option>
              {cols.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
        )}
        {series !== '' && (kind === 'bar' || kind === 'area') && (
          <label className="field" style={{ minWidth: 0 }}>
            <span className="field__label mono">{t('STACKED')}</span>
            <input type="checkbox" checked={stacked} onChange={(e) => setStacked(e.target.checked)} style={{ height: 38 }} />
          </label>
        )}
        <label className="field">
          <span className="field__label mono">{t('CHART NAME')}</span>
          <input className="field__input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <button className="btn btn--ghost" onClick={() => void preview()}>
          {t('PREVIEW')}
        </button>
        <Can>
          <button className="btn btn--primary" onClick={() => void once(save)} disabled={!svg || busy}>
            {t('SAVE + EMBED')}
          </button>
        </Can>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      {Object.keys(values).length > 0 && (
        <p className="hint mono">{t('Saved with these values — an embed always shows them: {values}', { values: describeValues(values) })}</p>
      )}

      {svg && <div className="chart-panel" dangerouslySetInnerHTML={{ __html: svg }} />}

      {embed && (
        <div className="embed-box">
          <span className="embed-box__label mono">{t('EMBED URL — RENDERS WITHOUT A SESSION')}</span>
          <div className="embed-box__row">
            <span className="embed-box__url">{embed}</span>
            <button
              className="btn btn--ghost btn--sm"
              onClick={() => void navigator.clipboard?.writeText(embed)}
            >
              {t('COPY')}
            </button>
          </div>
          <span className="embed-box__code">
            {verbatim(`<iframe src="${embed}" width="720" height="360" frameborder="0"></iframe>`)}
          </span>
        </div>
      )}
    </div>
  );
}
