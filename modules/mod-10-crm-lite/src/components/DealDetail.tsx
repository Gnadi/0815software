import { useCallback, useEffect, useState } from 'react';
import type { AppConfig, DealDetail } from '../../shared/types';
import { api, ApiError } from '../api';
import { fmtDateTime, fmtEur } from '../format';
import { ActivityBadge, FollowUpDue, StageBadge, activeStages } from './ui';
import { ActivityForm } from './ActivityForm';
import { DealEditor } from './DealEditor';
import { Can } from '../access';
import { said, t } from '../i18n';

export function DealDetailView({
  id,
  config,
  onBack,
  onOpenContact,
  onOpenCompany,
  onAuthLost,
}: {
  id: number;
  config: AppConfig;
  onBack: () => void;
  onOpenContact: (id: number) => void;
  onOpenCompany: (id: number) => void;
  onAuthLost: () => void;
}) {
  const [deal, setDeal] = useState<DealDetail | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);

  const load = useCallback(async () => {
    try {
      setDeal(await api.deal(id));
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Failed to load deal'));
    }
  }, [id, onAuthLost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(fn: () => Promise<unknown>) {
    try {
      await fn();
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof Error ? err.message : t('Action failed'));
    }
  }

  function move(toStage: string, label: string) {
    const note = window.prompt(t('Move to {label} — note (optional):', { label }), '');
    if (note === null) return;
    void act(() => api.moveStage(id, toStage, note || undefined));
  }

  function reopen() {
    const stages = activeStages(config.stages);
    const target = window.prompt(
      t('Reopen to which stage? ({stages})', { stages: stages.map((s) => said(s.label)).join(', ') }),
      said(stages[0]!.label),
    );
    if (target === null) return;
    // Typed as it is shown, or by its key; anything else is the server's to refuse.
    const typed = target.trim().toLowerCase();
    const stage = stages.find((s) => s.key === typed || said(s.label).toLowerCase() === typed);
    void act(() => api.reopenDeal(id, stage?.key ?? target));
  }

  if (!deal) {
    return <div className="boot mono">{error || t('LOADING…')}</div>;
  }

  const targets = config.stages.filter((s) => s.key !== deal.stage && !deal.terminal);

  return (
    <div>
      <button className="backlink mono" onClick={onBack}>
        {t('← BACK TO PIPELINE')}
      </button>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('DEAL #{id}', { id: deal.id })}</div>
          <h1 className="resource__title">{deal.title}</h1>
          <p className="resource__desc">
            <button className="linklike" onClick={() => onOpenCompany(deal.company_id)}>
              {deal.company_name}
            </button>
            {deal.primary_contact_id && deal.primary_contact_name && (
              <>
                {' · '}
                <button className="linklike" onClick={() => onOpenContact(deal.primary_contact_id!)}>
                  {deal.primary_contact_name}
                </button>
              </>
            )}
          </p>
        </div>
        <Can>
          <div className="resource__actions">
            <button className="btn btn--ghost" onClick={() => setEditing(true)}>
              {t('EDIT')}
            </button>
            {deal.terminal ? (
              <button className="btn btn--primary" onClick={reopen}>
                {t('REOPEN')}
              </button>
            ) : (
              targets.map((s) => (
                <button key={s.key} className="btn btn--ghost" onClick={() => move(s.key, said(s.label))}>
                  → {said(s.label).toUpperCase()}
                </button>
              ))
            )}
          </div>
        </Can>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}

      <div className="detail-grid">
        <div>
          <div className="section-title mono">{t('STAGE HISTORY (APPEND-ONLY)')}</div>
          <div className="timeline">
            {[...deal.stage_events].reverse().map((e) => (
              <div
                key={e.id}
                className={`tl-item ${e.kind === 'reopen' ? 'is-reopen' : e.to_stage === 'won' ? 'is-won' : ''}`}
              >
                <div className="tl-item__head">
                  <span className="tl-item__title">
                    {e.kind === 'open'
                      ? t('Opened at {stage}', { stage: labelFor(config, e.to_stage) })
                      : e.kind === 'reopen'
                        ? t('Reopened {from} → {to}', { from: labelFor(config, e.from_stage), to: labelFor(config, e.to_stage) })
                        : `${labelFor(config, e.from_stage)} → ${labelFor(config, e.to_stage)}`}
                  </span>
                  <span className="tl-item__time mono">{fmtDateTime(e.created_at)}{e.actor && ` · ${e.actor}`}</span>
                </div>
                {e.note && <div className="tl-item__body">{e.note}</div>}
              </div>
            ))}
          </div>

          <div className="section-title mono">{t('ACTIVITY TIMELINE')}</div>
          <Can>
            <ActivityForm
              config={config}
              dealId={deal.id}
              onLogged={() => void load()}
              onAuthLost={onAuthLost}
            />
          </Can>
          <div className="timeline" style={{ marginTop: 14 }}>
            {deal.activities.length === 0 && <div className="board__empty mono">{t('NO ACTIVITY YET')}</div>}
            {deal.activities.map((a) => (
              <div key={a.id} className="tl-item">
                <div className="tl-item__head">
                  <span className="tl-item__title">
                    <ActivityBadge type={a.type} /> {a.subject}
                  </span>
                  <span className="tl-item__time mono">{fmtDateTime(a.created_at)}</span>
                </div>
                {a.body && <div className="tl-item__body">{a.body}</div>}
                <FollowUpDue activity={a} />
              </div>
            ))}
          </div>
        </div>

        <div className="detail-side">
          <div className="panel">
            <div className="panel__label mono">{t('DEAL')}</div>
            <div>
              <StageBadge stageKey={deal.stage} label={deal.stage_label} />
            </div>
            <dl className="kv">
              <dt>{t('Value')}</dt>
              <dd>{fmtEur(deal.value_cents)}</dd>
              <dt>{t('Probability')}</dt>
              <dd>{t('{percent}%', { percent: deal.probability })}</dd>
              <dt>{t('Expected')}</dt>
              <dd>{fmtEur(deal.expected_value_cents)}</dd>
              <dt>{t('Created')}</dt>
              <dd>{fmtDateTime(deal.created_at)}</dd>
              <dt>{t('Owner')}</dt>
              <dd>
                {deal.owner ?? '—'}{' '}
                <Can>
                  <button
                    className="btn btn--ghost mono"
                    onClick={() => {
                      const next = window.prompt(t('Hand this deal to (their sign-in email; empty for nobody):'), deal.owner ?? '');
                      if (next === null) return;
                      void act(() => api.assignDeal(id, next.trim() || null));
                    }}
                  >
                    {t('HAND ON')}
                  </button>
                </Can>
              </dd>
            </dl>
            {deal.note && <div className="tl-item__body">{deal.note}</div>}
          </div>
        </div>
      </div>

      {editing && (
        <DealEditor
          config={config}
          deal={deal}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            void load();
          }}
          onAuthLost={onAuthLost}
        />
      )}
    </div>
  );
}

function labelFor(config: AppConfig, key: string | null): string {
  if (key === null) return '—';
  return said(config.stages.find((s) => s.key === key)?.label ?? key);
}
