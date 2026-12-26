import type { AppConfig } from '../../shared/types';
import { fmtEur } from '../format';
import { said, t } from '../i18n';

/**
 * Renders the approval brackets exactly as configured on the server
 * (fetched via /api/config) — the UI never duplicates the thresholds.
 * `activeTotalCents` highlights the bracket a given total falls into.
 */
export function ApprovalRules({
  config,
  activeTotalCents,
}: {
  config: AppConfig;
  activeTotalCents?: number;
}) {
  const label = (tier: number) => said(config.tiers.find((known) => known.tier === tier)?.label ?? `Tier ${tier}`);
  let prevBound = -1; // inclusive upper bound of the previous bracket, in cents
  return (
    <div className="rules">
      {config.rules.map((rule, i) => {
        const from = prevBound; // this bracket covers (from, to]
        const to = rule.max_total_cents;
        prevBound = to ?? Number.MAX_SAFE_INTEGER;
        const active =
          activeTotalCents !== undefined && activeTotalCents > from && (to === null || activeTotalCents <= to);
        const range =
          to === null
            ? t('ABOVE {amount}', { amount: fmtEur(from) })
            : from < 0
              ? t('UP TO {amount}', { amount: fmtEur(to) })
              : `${fmtEur(from + 1)} — ${fmtEur(to)}`;
        return (
          <div key={i} className={`rules__row mono ${active ? 'is-active' : ''}`}>
            <span>{active ? '▸ ' : ''}{range}</span>
            <span>{rule.tiers.map((tier) => `${tier} · ${label(tier).toUpperCase()}`).join('  +  ')}</span>
          </div>
        );
      })}
      <div className="rules__hint mono">
        {t('THRESHOLDS ARE SERVER CONFIG (server/approval-config.ts) — FROZEN PER PO AT SUBMIT')}
      </div>
    </div>
  );
}
