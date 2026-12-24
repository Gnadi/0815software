import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type MatchingSettingsResponse } from '../api';
import { Can, useCan } from '../access';
import { fmtEur } from '../format';
import { centsToInput, decimalText, parseDecimal, parseEurToCents } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { fmtDate } from '../when';
import { t } from '../i18n';

/**
 * The three-way match rules and the receiving warehouse — the office's
 * (`manage`), shown to everyone so a held invoice can be explained.
 */
export function MatchingSettingsView({ onAuthLost }: { onAuthLost: () => void }) {
  const [data, setData] = useState<MatchingSettingsResponse | null>(null);
  const [percent, setPercent] = useState('');
  const [cap, setCap] = useState('');
  const [warehouse, setWarehouse] = useState('');
  const [lineMatching, setLineMatching] = useState(true);
  const [notifyNow, setNotifyNow] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const canManage = useCan('manage');

  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onAuthLost();
      else setError(err instanceof ApiError && err.details.length > 0 ? `${err.message}: ${err.details.map((d) => d.message).join(' · ')}` : err instanceof Error ? err.message : t('Request failed'));
    },
    [onAuthLost],
  );

  const load = useCallback(async () => {
    try {
      const d = await api.matchingSettings();
      setData(d);
      setPercent(decimalText(d.settings.tolerance_percent));
      setCap(centsToInput(d.settings.tolerance_cap_cents));
      setWarehouse(d.settings.receiving_warehouse ?? '');
      setLineMatching(d.settings.line_matching);
      setNotifyNow(d.settings.notify_now_from_cents === null ? '' : centsToInput(d.settings.notify_now_from_cents));
    } catch (err) {
      handle(err);
    }
  }, [handle]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    setError('');
    setSaved(false);
    const tolerance = parseDecimal(percent);
    const capCents = parseEurToCents(cap);
    const notifyCents = notifyNow.trim() === '' ? null : parseEurToCents(notifyNow);
    if (tolerance === null) return setError(t('The tolerance is not a number, e.g. 2,5'));
    if (capCents === null) return setError(t('The most a tolerance may be is not an amount, e.g. 1.000,00'));
    if (notifyNow.trim() !== '' && notifyCents === null) return setError(t('The amount to notify from is not an amount, e.g. 1.000,00 — or empty'));
    try {
      await api.saveMatchingSettings({
        tolerance_percent: tolerance,
        tolerance_cap_cents: capCents,
        receiving_warehouse: warehouse || null,
        line_matching: lineMatching,
        notify_now_from_cents: notifyCents,
      });
      await load();
      setSaved(true);
    } catch (err) {
      handle(err);
    }
  }

  if (!data) return error ? <div className="resource__error mono" role="alert">{error}</div> : <div className="boot mono">{t('LOADING…')}</div>;
  const s = data.settings;
  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ PRC.05 · MATCHING')}</div>
          <h1 className="resource__title">{t('Receiving & three-way match')}</h1>
          <p className="resource__desc">
            {t('An invoice against a PO is paid without anyone releasing it when its net amount is no more than what has arrived, valued at the PO\'s prices, plus the tolerance: {value} % of it, at most {tolerance_cap_cents}. More than that is held in MOD-04 until the goods arrive or a manager releases it with a reason.', { value: String(s.tolerance_percent).replace('.', ','), tolerance_cap_cents: fmtEur(s.tolerance_cap_cents) })}
          </p>
          <p className="resource__desc">
            {s.line_matching
              ? t('When the invoice comes with its lines, each is matched too — by SKU, else by its exact description: no more invoiced than arrived or was ordered, at no more than the PO price plus the tolerance %. A line not on the PO (freight) holds the invoice only above the cap.')
              : t('Line matching is off: only the net amount is compared, whatever the invoice lines say.')}
          </p>
        </div>
      </div>

      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {saved && <div className="mono table__id" role="status">{t('SAVED')}</div>}

      <div className="receive-bar">
        <label className="field">
          <span className="field__label mono">{t('TOLERANCE %')}</span>
          <DecimalInput className="field__input receive-input" value={percent} disabled={!canManage} onText={setPercent} />
        </label>
        <label className="field" title={t('A PO at or above this total reaches the approvers at once; below it, in their morning briefing or end-of-day wrap-up. Empty: always in the digest.')}>
          <span className="field__label mono">{t('NOTIFY APPROVERS AT ONCE FROM (€)')}</span>
          <DecimalInput money className="field__input receive-input" value={notifyNow} placeholder={t('digest only')} disabled={!canManage} onText={setNotifyNow} />
        </label>
        <label className="field">
          <span className="field__label mono">{t('AT MOST (€)')}</span>
          <DecimalInput money className="field__input receive-input" value={cap} disabled={!canManage} onText={setCap} />
        </label>
        <label className="field" style={{ minWidth: 220 }}>
          <span className="field__label mono">{t('RECEIVING WAREHOUSE (MOD-03)')}</span>
          {data.warehouses ? (
            <select className="field__input" value={warehouse} disabled={!canManage} onChange={(e) => setWarehouse(e.target.value)}>
              <option value="">{t('— book no stock —')}</option>
              {data.warehouses.map((w) => (
                <option key={w.code} value={w.code}>
                  {w.code} · {w.name}
                </option>
              ))}
            </select>
          ) : (
            <input
              className="field__input"
              value={warehouse}
              disabled={!canManage}
              placeholder={data.inventory_configured ? t('MOD-03 is not answering — type the code') : t('Set INVENTORY_URL to book stock')}
              onChange={(e) => setWarehouse(e.target.value)}
            />
          )}
        </label>
        <label className="field">
          <span className="field__label mono">{t('MATCH LINE BY LINE')}</span>
          <input type="checkbox" checked={lineMatching} disabled={!canManage} onChange={(e) => setLineMatching(e.target.checked)} />
        </label>
        <Can level="manage">
          <button className="btn btn--primary" onClick={() => void save()}>
            {t('SAVE →')}
          </button>
        </Can>
      </div>
      {data.updated_by && (
        <p className="resource__desc mono table__id">
          {t('CHANGED {updated_at} BY {updated_by}', { updated_at: fmtDate(data.updated_at), updated_by: data.updated_by })}
        </p>
      )}
    </div>
  );
}
