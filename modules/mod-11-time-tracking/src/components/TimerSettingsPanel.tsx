import { useCallback, useEffect, useState } from 'react';
import type { ReminderSent, TimerSettings } from '../../shared/types';
import { timer as timerApi } from '../api';
import { fmtDate, fmtDateTime } from '../when';
import { t, tn } from '../i18n';

/**
 * The office's part of the timer: the time zone that decides what "today"
 * and "midnight" mean, and the reminders (server/reminders.ts) — each off
 * until switched on here, sent through PS-03 once per person and occasion.
 */
const WEEKDAYS = [t('Monday'), t('Tuesday'), t('Wednesday'), t('Thursday'), t('Friday'), t('Saturday'), t('Sunday')];

export function TimerSettingsPanel({ onError }: { onError: (err: unknown) => void }) {
  const [s, setS] = useState<TimerSettings | null>(null);
  const [meta, setMeta] = useState<{ updated_at: string | null; updated_by: string | null; notification_configured: boolean } | null>(null);
  const [sent, setSent] = useState<ReminderSent[]>([]);
  const [due, setDue] = useState<{ kind: string; name: string; ref: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      const [settings, reminders] = await Promise.all([timerApi.settings(), timerApi.reminders()]);
      setS(settings.settings);
      setMeta(settings);
      setSent(reminders.sent);
      setDue(reminders.due);
    } catch (err) {
      onError(err);
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    if (!s) return;
    setBusy(true);
    setNote('');
    try {
      await timerApi.saveSettings(s);
      await load();
      setNote(t('Saved.'));
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  }

  async function sendNow() {
    setBusy(true);
    setNote('');
    try {
      const r = await timerApi.runReminders();
      setNote(tn(r.sent.length, '{n} reminder sent.', '{n} reminders sent.'));
      await load();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  }

  if (!s || !meta) return null;
  return (
    <>
      <div className="section-title mono">{t('TIMER & REMINDERS · THE OFFICE\'S')}</div>
      <p className="resource__desc mono">
        {meta.notification_configured ? t('Reminders go out through PS-03, once per person and occasion.') : t('PS-03 is not connected (NOTIFICATION_URL): no reminder is sent until it is.')}
        {meta.updated_at && ` ${t('Last changed by {person}, {time}.', { person: meta.updated_by, time: fmtDateTime(meta.updated_at) })}`}
      </p>
      <div className="editbar">
        <label className="field">
          <span className="field__label mono">{t('TIME ZONE')}</span>
          <input className="field__input" value={s.timezone} onChange={(e) => setS({ ...s, timezone: e.target.value })} />
        </label>
        <label className="field">
          <span className="field__label mono">{t('PS-03 CHANNEL')}</span>
          <input className="field__input" value={s.channel} onChange={(e) => setS({ ...s, channel: e.target.value })} />
        </label>
      </div>
      <div className="editbar">
        <label className="field">
          <span className="field__label mono">{t('REMIND: LAST WEEK NOT SUBMITTED')}</span>
          <input type="checkbox" checked={s.week_reminder.enabled} onChange={(e) => setS({ ...s, week_reminder: { ...s.week_reminder, enabled: e.target.checked } })} />
        </label>
        <label className="field">
          <span className="field__label mono">{t('FROM{#a day onwards}')}</span>
          <select className="field__input" value={s.week_reminder.weekday} onChange={(e) => setS({ ...s, week_reminder: { ...s.week_reminder, weekday: Number(e.target.value) } })}>
            {WEEKDAYS.map((d, i) => (
              <option key={d} value={i + 1}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label mono">{t('AT (HOUR)')}</span>
          <input className="field__input field__input--narrow" type="number" min={0} max={23} value={s.week_reminder.hour} onChange={(e) => setS({ ...s, week_reminder: { ...s.week_reminder, hour: Number(e.target.value) } })} />
        </label>
      </div>
      <div className="editbar">
        <label className="field">
          <span className="field__label mono">{t('REMIND: TIMER STILL RUNNING')}</span>
          <input type="checkbox" checked={s.timer_reminder.enabled} onChange={(e) => setS({ ...s, timer_reminder: { ...s.timer_reminder, enabled: e.target.checked } })} />
        </label>
        <label className="field">
          <span className="field__label mono">{t('AFTER (HOURS)')}</span>
          <input
            className="field__input field__input--narrow"
            type="number"
            min={0.5}
            max={24}
            step={0.5}
            value={s.timer_reminder.after_minutes / 60}
            onChange={(e) => setS({ ...s, timer_reminder: { ...s.timer_reminder, after_minutes: Math.round(Number(e.target.value) * 60) } })}
          />
        </label>
        <button className="btn btn--primary" disabled={busy} onClick={() => void save()}>
          {t('SAVE →')}
        </button>
        <button className="btn" disabled={busy || !meta.notification_configured || due.length === 0} onClick={() => void sendNow()}>
          {t('SEND {count} DUE NOW', { count: due.length })}
        </button>
      </div>
      {note && <div className="mono table__id">{note}</div>}
      <div className="table-wrap">
        <table className="table">
          <tbody>
            {sent.length === 0 && (
              <tr>
                <td className="table__empty mono">{t('NO REMINDERS SENT YET')}</td>
              </tr>
            )}
            {sent.map((r) => (
              <tr key={r.id}>
                <td className="mono table__id">{fmtDateTime(r.sent_at)}</td>
                <td>{r.employee_name}</td>
                <td className="mono">{r.kind === 'week_not_submitted' ? t('week of {ref} not submitted', { ref: fmtDate(r.ref) }) : t('timer left running')}</td>
                <td className="mono table__id">{r.to_address}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
