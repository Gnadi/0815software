import { useCallback, useEffect, useState } from 'react';
import type { DunningRow, DunningSettings, FieldError } from '../../shared/types';
import { Can, useCan } from '../access';
import { api, ApiError, dunningLetterUrl } from '../api';
import { centsToInput, fmtDate, fmtEur, parseEurToCents } from '../format';
import { fieldName } from '../field-names';
import { decimalText, parseDecimal } from '../numbers';
import { DecimalInput } from './DecimalInput';
import { said, t, tn } from '../i18n';

/**
 * DUNNING — the overdue invoices and which reminder each needs next.
 *
 * Everything in the table is derived by the server on every load (how late,
 * which level, from when); the only thing stored is each notice that went
 * out, whose letter stays downloadable as it was sent. Issuing one notice is
 * ordinary work; a run over every due invoice and the levels themselves are
 * the admin's (`manage`).
 */

interface Props {
  onOpenInvoice: (id: number) => void;
  onAuthLost: () => void;
}

export function DunningView({ onOpenInvoice, onAuthLost }: Props) {
  const [rows, setRows] = useState<DunningRow[] | null>(null);
  const [settings, setSettings] = useState<DunningSettings | null>(null);
  const [error, setError] = useState('');
  const [details, setDetails] = useState<FieldError[]>([]);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const canManage = useCan('manage');

  const handle = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) {
        onAuthLost();
        return;
      }
      setError(err instanceof Error ? err.message : t('Request failed'));
      setDetails(err instanceof ApiError ? err.details : []);
    },
    [onAuthLost],
  );

  const load = useCallback(async () => {
    try {
      const data = await api.dunning();
      setRows(data.rows);
      setSettings(data.settings);
    } catch (err) {
      handle(err);
    }
  }, [handle]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(action: () => Promise<string>) {
    setBusy(true);
    setError('');
    setDetails([]);
    setNotice('');
    try {
      setNotice(await action());
      await load();
    } catch (err) {
      handle(err);
    } finally {
      setBusy(false);
    }
  }

  const due = rows?.filter((r) => r.due_now) ?? [];

  return (
    <div>
      <div className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{t('§ INV.05 · RECEIVABLES')}</div>
          <h1 className="resource__title">{t('Dunning')}</h1>
          <p className="resource__desc">
            {t('Overdue invoices with an open amount, and the reminder each needs next. Levels go in order, with at least {days} days between two notices. Fees and interest are stated on the letter, not booked onto the invoice.', { days: settings?.min_days_between ?? '…' })}
          </p>
        </div>
        <Can level="manage">
          <div className="resource__actions">
            <button
              className="btn btn--primary"
              disabled={busy || due.length === 0}
              onClick={() =>
                void act(async () => {
                  const { issued, skipped } = await api.dunningRun();
                  const left = skipped.map((s) => `${s.number}: ${said(s.reason)}`).join('; ');
                  const done = tn(issued.length, '{n} notice issued', '{n} notices issued');
                  return left ? t('{done} — not reminded: {list}', { done, list: left }) : done;
                })
              }
            >
              {t('RUN — {count} DUE', { count: due.length })}
            </button>
          </div>
        </Can>
      </div>

      {error && (
        <div className="resource__error mono" role="alert">
          {error}
          {details.map((d) => (
            <div key={d.field + d.message}>
              {fieldName(d.field)}: {d.message}
            </div>
          ))}
        </div>
      )}
      {notice && <div className="totals__row mono">{notice}</div>}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Invoice')}</th>
              <th>{t('Customer')}</th>
              <th>{t('Due')}</th>
              <th className="table__num">{t('Days late')}</th>
              <th className="table__num">{t('Open')}</th>
              <th>{t('Sent')}</th>
              <th>{t('Next')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows?.length === 0 && (
              <tr>
                <td className="table__empty mono" colSpan={8}>
                  {t('NOTHING OVERDUE')}
                </td>
              </tr>
            )}
            {rows?.map((r) => (
              <tr key={r.invoice_id}>
                <td>
                  <button className="linklike mono" onClick={() => onOpenInvoice(r.invoice_id)}>
                    {r.number}
                  </button>
                </td>
                <td>{r.customer_name}</td>
                <td className="mono">{fmtDate(r.due_date)}</td>
                <td className="table__num mono">{r.days_overdue}</td>
                <td className="table__num mono">{fmtEur(r.open_cents)}</td>
                <td>
                  {r.notices.length === 0
                    ? '—'
                    : r.notices.map((n) => (
                        <div key={n.id}>
                          <a className="linklike mono" href={dunningLetterUrl(n.id)}>
                            {n.level_name} · {fmtDate(n.issued_on)}
                          </a>
                        </div>
                      ))}
                </td>
                <td className="mono">
                  {r.next_level_name === null ? t('ALL LEVELS SENT') : r.due_now ? r.next_level_name : t('{level} from {date}', { level: r.next_level_name, date: fmtDate(r.next_on!) })}
                </td>
                <td className="table__rowactions">
                  {r.due_now && (
                    <Can>
                      <button
                        className="rowbtn mono"
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            const issued = await api.issueDunningNotice(r.invoice_id);
                            return t('{level} for {number} issued', { level: issued.level_name, number: r.number });
                          })
                        }
                      >
                        {t('ISSUE {level}', { level: r.next_level_name?.toUpperCase() })}
                      </button>
                    </Can>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {settings && <LevelsPanel settings={settings} editable={canManage} onSaved={load} onError={handle} />}
    </div>
  );
}

const rateText = (s: DunningSettings) => (s.interest_rate_percent === null ? '' : decimalText(s.interest_rate_percent));

/** The dunning levels — read-only below `manage`. */
function LevelsPanel({
  settings,
  editable,
  onSaved,
  onError,
}: {
  settings: DunningSettings;
  editable: boolean;
  onSaved: () => Promise<void>;
  onError: (err: unknown) => void;
}) {
  const [form, setForm] = useState(settings);
  const [saved, setSaved] = useState('');
  // Fee and interest as typed, read when saving: turning them into numbers on
  // every keystroke eats the comma — "11,27" became 1127 %.
  const [fees, setFees] = useState(() => settings.levels.map((l) => centsToInput(l.fee_cents)));
  const [interest, setInterest] = useState(() => rateText(settings));

  useEffect(() => {
    setForm(settings);
    setFees(settings.levels.map((l) => centsToInput(l.fee_cents)));
    setInterest(rateText(settings));
  }, [settings]);

  const setLevel = (i: number, patch: Partial<DunningSettings['levels'][number]>) =>
    setForm({ ...form, levels: form.levels.map((l, j) => (j === i ? { ...l, ...patch } : l)) });

  async function save() {
    setSaved('');
    const feeCents = fees.map((text) => (text.trim() === '' ? 0 : parseEurToCents(text)));
    const rate = interest.trim() === '' ? null : parseDecimal(interest);
    const badFee = feeCents.indexOf(null);
    if (badFee >= 0) return onError(new Error(t('The fee of {name} is not an amount, e.g. 12,50', { name: form.levels[badFee]!.name })));
    if (interest.trim() !== '' && rate === null) return onError(new Error(t('The interest is not a number, e.g. 11,27')));
    try {
      const res = await api.saveDunningSettings({
        ...form,
        levels: form.levels.map((l, i) => ({ ...l, fee_cents: feeCents[i]! })),
        interest_rate_percent: rate,
      });
      setSaved(t('Saved by {person}', { person: res.updated_by ?? '—' }));
      await onSaved();
    } catch (err) {
      onError(err);
    }
  }

  return (
    <div style={{ marginTop: 32 }}>
      <div className="section-title mono">{t('LEVELS')}</div>
      {form.levels.map((level, i) => (
        <div key={i} className="editbar" style={{ alignItems: 'flex-start', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
          <input aria-label={t('Name of level {number}', { number: i + 1 })} className="field__input" style={{ width: 180 }} disabled={!editable} value={level.name} onChange={(e) => setLevel(i, { name: e.target.value })} />
          <label className="mono">
            {t('FROM DAY')}{' '}
            <input className="field__input" style={{ width: 70 }} disabled={!editable} value={level.days_after_due} onChange={(e) => setLevel(i, { days_after_due: Number(e.target.value) })} />
          </label>
          <label className="mono">
            {t('FEE €')}{' '}
            <DecimalInput money style={{ width: 90 }} disabled={!editable} value={fees[i] ?? ''} onText={(text) => setFees(fees.map((f, j) => (j === i ? text : f)))} />
          </label>
          <textarea aria-label={t('Letter text of level {number}', { number: i + 1 })} className="field__input" style={{ width: '100%', minHeight: 60 }} disabled={!editable} value={level.text} onChange={(e) => setLevel(i, { text: e.target.value })} />
        </div>
      ))}
      <div className="editbar" style={{ gap: 12 }}>
        <label className="mono">
          {t('DAYS BETWEEN NOTICES')}{' '}
          <input className="field__input" style={{ width: 70 }} disabled={!editable} value={form.min_days_between} onChange={(e) => setForm({ ...form, min_days_between: Number(e.target.value) })} />
        </label>
        <label className="mono">
          {t('INTEREST % P.A.')}{' '}
          <DecimalInput style={{ width: 90 }} disabled={!editable} placeholder={t('none')} value={interest} onText={setInterest} />
        </label>
        {editable && (
          <button className="btn btn--primary" onClick={() => void save()}>
            {t('SAVE LEVELS')}
          </button>
        )}
        {saved && <span className="mono table__id" role="status">{saved}</span>}
      </div>
    </div>
  );
}
