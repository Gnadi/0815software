import { useCallback, useEffect, useState } from 'react';
import type { AppConfig, DealRow, StageInfo, StageMetric } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtEur } from '../format';
import { DealEditor } from './DealEditor';
import { Can } from '../access';
import { Pager, usePagedList, type PageRequest } from '../paging';
import { said, t, tn } from '../i18n';

export function PipelineBoard({
  config,
  onOpen,
  onAuthLost,
}: {
  config: AppConfig;
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}) {
  const [totals, setTotals] = useState<StageMetric[]>([]);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  // Bumped after a move: every column fetches its page again.
  const [version, setVersion] = useState(0);

  const onError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load deals'));
    },
    [onAuthLost],
  );

  // A column's count and sums cover all its deals, not the page it shows:
  // they come from the server's derived metrics.
  useEffect(() => {
    api
      .metrics()
      .then((m) => setTotals(m.stages))
      .catch(onError);
  }, [version, onError]);

  const load = useCallback(async () => setVersion((v) => v + 1), []);

  async function move(deal: DealRow, to: StageInfo) {
    const note = window.prompt(t('Move "{title}" to {stage} — note (optional):', { title: deal.title, stage: said(to.label) }), '');
    if (note === null) return;
    try {
      await api.moveStage(deal.id, to.key, note || undefined);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Move failed'));
    }
  }

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('PIPELINE')}</div>
          <h1 className="resource__title">{t('Board')}</h1>
          <p className="resource__desc">
            {t('Columns come straight from the pipeline config. Move a deal with the stage buttons on its card; each move appends an event to the deal\'s history.')}
          </p>
        </div>
        <div className="resource__actions">
          <Can>
            <button className="btn btn--primary" onClick={() => setCreating(true)}>
              {t('+ NEW DEAL')}
            </button>
          </Can>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="board">
        {config.stages.map((stage) => (
          <BoardColumn
            key={stage.key}
            stage={stage}
            stages={config.stages}
            metric={totals.find((m) => m.key === stage.key)}
            version={version}
            onOpen={onOpen}
            onMove={move}
            onError={onError}
          />
        ))}
      </div>

      {creating && (
        <DealEditor
          config={config}
          onClose={() => setCreating(false)}
          onSaved={(id) => {
            setCreating(false);
            onOpen(id);
          }}
          onAuthLost={onAuthLost}
        />
      )}
    </div>
  );
}

/** One stage's deals, a page at a time. */
function BoardColumn({
  stage,
  stages,
  metric,
  version,
  onOpen,
  onMove,
  onError,
}: {
  stage: StageInfo;
  stages: StageInfo[];
  metric: StageMetric | undefined;
  version: number;
  onOpen: (id: number) => void;
  onMove: (deal: DealRow, to: StageInfo) => Promise<void>;
  onError: (err: unknown) => void;
}) {
  const fetchPage = useCallback(
    async (page: PageRequest, signal: AbortSignal) => {
      const res = await api.deals(new URLSearchParams({ stage: stage.key }), page, signal);
      return { items: res.deals, total: res.total };
    },
    [stage.key],
  );
  const page = usePagedList<DealRow>(fetchPage, stage.key, onError);
  const { reload } = page;
  useEffect(() => {
    if (version > 0) void reload();
  }, [version, reload]);

  const columnDeals = page.items ?? [];
  const count = metric?.count ?? page.total;
  const targets = stages.filter((s) => s.key !== stage.key && !stage.terminal);
  return (
    <div className={`board__col ${stage.terminal ? 'is-terminal' : ''}`}>
      <div className="board__colhead">
        <div className="board__coltitle">
          <span className="board__colname">{said(stage.label)}</span>
          <span className="board__colprob mono">{t('{percent}%', { percent: stage.probability })}</span>
        </div>
        <div className="board__coltotals mono">
          <span>
            <strong>{count}</strong> {tn(count, 'deal · {amount}', 'deals · {amount}', { amount: fmtEur(metric?.value_cents ?? 0) })}
          </span>
          <span>{t('expected {amount}', { amount: fmtEur(metric?.expected_value_cents ?? 0) })}</span>
        </div>
      </div>
      <div className="board__cards">
        {columnDeals.length === 0 && <div className="board__empty mono">{t('EMPTY')}</div>}
        {columnDeals.map((deal) => (
          <div className="card" key={deal.id}>
            <button className="card__title linklike" onClick={() => onOpen(deal.id)}>
              {deal.title}
            </button>
            <div className="card__company mono">{deal.company_name}</div>
            <div className="card__row">
              <span className="card__value">{fmtEur(deal.value_cents)}</span>
              <span className="card__expected mono">{t('exp {amount}', { amount: fmtEur(deal.expected_value_cents) })}</span>
            </div>
            {!stage.terminal && targets.length > 0 && (
              <Can>
                <div className="card__move">
                  {targets.map((to) => (
                    <button
                      key={to.key}
                      className="card__movebtn"
                      onClick={() => void onMove(deal, to)}
                      title={t('Move to {label}', { label: said(to.label) })}
                    >
                      → {said(to.label)}
                    </button>
                  ))}
                </div>
              </Can>
            )}
          </div>
        ))}
      </div>
      <Pager offset={page.offset} total={page.total} onChange={page.setOffset} />
    </div>
  );
}
