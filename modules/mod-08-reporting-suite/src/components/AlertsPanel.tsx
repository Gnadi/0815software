import { useCallback, useEffect, useState } from 'react';
import { api, errorText, type ReportAlert } from '../api';
import { cell } from '../format';
import { parseDecimal } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { t } from '../i18n';

const describe = (a: ReportAlert): string => {
  const vars = { column: a.column_name, threshold: cell(a.threshold) };
  return a.op === 'above' ? t('{column} above {threshold}', vars) : t('{column} below {threshold}', vars);
};

/**
 * "Tell me when …" — a person's thresholds on this report's figure: the named
 * column of the first row, checked on every run, a push when it crosses
 * (server/alerts.ts). Anyone who may read the report may set their own.
 */
export function AlertsPanel({ reportId, columns }: { reportId: number; columns: string[] }) {
  const [alerts, setAlerts] = useState<ReportAlert[]>([]);
  const [column, setColumn] = useState(columns[0] ?? '');
  const [op, setOp] = useState<'above' | 'below'>('above');
  const [threshold, setThreshold] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setAlerts((await api.alerts(reportId)).alerts);
    } catch (err) {
      setError(errorText(err, t('Could not load your alerts')));
    }
  }, [reportId]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!columns.includes(column)) setColumn(columns[0] ?? '');
  }, [columns, column]);

  return (
    <div className="alerts">
      <div className="field__label mono">{t('TELL ME WHEN THE FIRST ROW’S …')}</div>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      <form
        className="alerts__form"
        onSubmit={(e) => {
          e.preventDefault();
          setError('');
          api
            .createAlert(reportId, { column, op, threshold: parseDecimal(threshold) ?? NaN })
            .then(() => {
              setThreshold('');
              return load();
            })
            .catch((err) => setError(errorText(err, t('Could not save the alert'))));
        }}
      >
        <select className="field__input" value={column} onChange={(e) => setColumn(e.target.value)} aria-label={t('Column')}>
          {columns.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <select className="field__input" value={op} onChange={(e) => setOp(e.target.value as 'above' | 'below')} aria-label={t('Direction')}>
          <option value="above">{t('goes above')}</option>
          <option value="below">{t('goes below')}</option>
        </select>
        <DecimalInput signed value={threshold} onText={setThreshold} placeholder={t('value{#threshold}')} aria-label={t('Threshold')} />
        <button className="btn mono" type="submit" disabled={!column || threshold.trim() === ''}>
          {t('ADD')}
        </button>
      </form>
      {alerts.length > 0 && (
        <ul className="alerts__list mono">
          {alerts.map((a) => (
            <li key={a.id}>
              {describe(a)}{' '}
              <button className="btn btn--ghost mono" onClick={() => {
                  if (window.confirm(t('Remove the alert "{alert}"?', { alert: describe(a) }))) void api.deleteAlert(a.id).then(load).catch((err) => setError(errorText(err, t('Could not remove it'))));
                }}>
                {t('REMOVE')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
