import { useCallback, useEffect, useState } from 'react';
import type { ChartRow } from '../../shared/types';
import { api, ApiError, chartImageUrl } from '../api';
import { Can, useCan } from '../access';
import { describeValues } from './ParamForm';
import { CHART_LABELS } from '../labels';
import { t } from '../i18n';

interface Props {
  onAuthLost: () => void;
}

export function ChartsView({ onAuthLost }: Props) {
  const [charts, setCharts] = useState<ChartRow[]>([]);
  const [embeds, setEmbeds] = useState<Record<number, string>>({});
  const [error, setError] = useState('');
  // Minting an embed URL is publishing (edit); below that none is asked for.
  const canPublish = useCan('edit');

  const load = useCallback(async () => {
    try {
      const { charts } = await api.charts();
      setCharts(charts);
      const map: Record<number, string> = {};
      for (const c of canPublish ? charts : []) {
        const e = await api.chartEmbed(c.id);
        map[c.id] = `${window.location.origin}${e.path}`;
      }
      setEmbeds(map);
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError(err instanceof Error ? err.message : t('Failed to load charts'));
    }
  }, [onAuthLost, canPublish]);

  useEffect(() => {
    void load();
  }, [load]);

  async function remove(id: number) {
    if (!confirm(t('Delete this chart? Its embed URL will stop working.'))) return;
    try {
      await api.deleteChart(id);
      void load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setError(err instanceof Error ? err.message : t('Delete failed'));
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('SAVED CHARTS')}</div>
          <h1 className="resource__title">{t('Charts')}</h1>
          <p className="resource__desc">
            {t('Hand-rolled SVG charts — bar, line, area and pie, one series or several — rendered server-side from a report. Each has a signed embed URL that renders standalone — no login — for use in an iframe, always with the parameter values it was saved with. Build new charts from a report’s Chart tab.')}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      {charts.length === 0 ? (
        <div className="table-wrap">
          <div className="table__empty mono">{t('NO CHARTS YET — OPEN A REPORT AND USE THE CHART TAB')}</div>
        </div>
      ) : (
        <div className="cardlist">
          {charts.map((c) => (
            <div key={c.id} style={{ display: 'grid', gap: 12 }}>
              <div className="resource__head" style={{ marginBottom: 0 }}>
                <div>
                  <div className="reportcard__name">{c.name}</div>
                  <div className="reportcard__desc mono">
                    {(c.kind === 'pie' ? t('pie{#chart}') : CHART_LABELS[c.kind]).toUpperCase()}
                    {c.series_column ? ` · ${c.stacked ? t('BY {column}, STACKED', { column: c.series_column }) : t('BY {column}', { column: c.series_column })}` : ''} · {c.report_name} · {c.x_column} × {c.y_column}
                  </div>
                  {Object.keys(c.param_values).length > 0 && (
                    <div className="reportcard__desc mono">{describeValues(c.param_values)}</div>
                  )}
                </div>
                <div className="reportcard__actions">
                  <Can>
                    <button className="rowbtn rowbtn--danger" onClick={() => void remove(c.id)}>
                      {t('DELETE')}
                    </button>
                  </Can>
                </div>
              </div>
              <div className="chart-panel">
                <img src={chartImageUrl(c.id)} alt={c.name} />
              </div>
              {embeds[c.id] && (
                <div className="embed-box">
                  <span className="embed-box__label mono">{t('EMBED URL')}</span>
                  <div className="embed-box__row">
                    <span className="embed-box__url">{embeds[c.id]}</span>
                    <button
                      className="btn btn--ghost btn--sm"
                      onClick={() => void navigator.clipboard?.writeText(embeds[c.id]!)}
                    >
                      {t('COPY')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
