import { useEffect, useState, type FormEvent } from 'react';
import { PRIORITIES, type Priority } from '../../shared/types';
import { api, ApiError, type WebIntakeResult } from '../api';
import { priorityLabel } from '../format';
import { Draft } from '../unsaved';
import { FilePicker, toUploads } from './Files';
import { PublicEyebrow } from './PublicEyebrow';
import { t, verbatim } from '../i18n';

const PRIORITY_HINTS: Record<Priority, string> = {
  low: t('A minor issue or a suggestion.'),
  normal: t('Something is wrong but I can work around it.'),
  high: t('A serious problem affecting my work.'),
  urgent: t('Everything is blocked / production is down.'),
};
const MILDEST_FIRST = [...PRIORITIES].reverse();

export function PublicSubmit() {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [priority, setPriority] = useState<Priority>('normal');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<WebIntakeResult | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [limits, setLimits] = useState<{ max_bytes: number; per_message: number } | null>(null);

  useEffect(() => {
    api
      .publicConfig()
      .then((c) => setLimits(c.attachments))
      .catch(() => setLimits(null));
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await api.submitWeb({
        requester_name: name,
        requester_email: email,
        subject,
        body,
        priority,
        attachments: await toUploads(files),
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('Could not submit the ticket'));
    } finally {
      setBusy(false);
    }
  }

  if (result) {
    const link = `${window.location.origin}/ticket/${encodeURIComponent(result.ref)}?token=${encodeURIComponent(result.token)}`;
    return (
      <div className="public">
        <div className="public__card">
          <div className="public__head">
            {/* No language here: choosing one reloads, and the link below is shown only once. */}
            <div className="public__eyebrow mono">{verbatim('MOD-12')} · {t('SUPPORT DESK')}</div>
            <h1 className="public__title">{t('Ticket received')}</h1>
            <p className="public__lede">
              {t('Keep the link below — it is the only way to check the status of this ticket and add follow-ups. We did not create an account for you.')}
            </p>
          </div>
          <div className="receipt">
            <div className="receipt__label mono">{t('YOUR TICKET REFERENCE')}</div>
            <div className="receipt__ref">{result.ref}</div>
            <div className="receipt__label mono">{t('PRIVATE STATUS LINK')}</div>
            <div className="receipt__link">{link}</div>
            <a className="btn btn--primary" href={link}>
              {t('VIEW TICKET STATUS →')}
            </a>
          </div>
          <div className="public__foot mono">
            <a href="/">{t('← SUBMIT ANOTHER TICKET')}</a>
            <a href="/agent">{t('AGENT SIGN IN ↗')}</a>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="public">
      <form className="public__card" onSubmit={(e) => void submit(e)}>
        <div className="public__head">
          <PublicEyebrow>
            {verbatim('MOD-12')} · {t('SUPPORT DESK')}
          </PublicEyebrow>
          <h1 className="public__title">{t('Submit a ticket')}</h1>
          <p className="public__lede">
            {t('Tell us what is going wrong. You will get a reference and a private link to track progress — no sign-up needed.')}
          </p>
        </div>

        <Draft>
        <div className="public__panel">
          {error && <div className="resource__error mono" role="alert">{error}</div>}

          <label className="field">
            <span className="field__label mono">
              {t('YOUR NAME')} <span className="field__req">*</span>
            </span>
            <input className="field__input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          </label>

          <label className="field">
            <span className="field__label mono">
              {t('EMAIL')} <span className="field__req">*</span>
            </span>
            <input
              className="field__input"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
            />
          </label>

          <label className="field">
            <span className="field__label mono">
              {t('SUBJECT')} <span className="field__req">*</span>
            </span>
            <input className="field__input" value={subject} onChange={(e) => setSubject(e.target.value)} />
          </label>

          <label className="field">
            <span className="field__label mono">
              {t('WHAT HAPPENED')} <span className="field__req">*</span>
            </span>
            <textarea className="field__input" value={body} onChange={(e) => setBody(e.target.value)} />
          </label>

          {limits && (
            <div className="field">
              <span className="field__label mono">{t('SCREENSHOTS, LOGS, DOCUMENTS')}</span>
              <FilePicker files={files} onChange={setFiles} maxBytes={limits.max_bytes} perMessage={limits.per_message} disabled={busy} />
            </div>
          )}

          <div className="field">
            <span className="field__label mono">{t('PRIORITY HINT')}</span>
            <div className="chooser">
              {MILDEST_FIRST.map((p) => (
                <button type="button" key={p} className={`chooser__btn ${priority === p ? 'is-active' : ''}`} onClick={() => setPriority(p)} title={PRIORITY_HINTS[p]}>
                  {priorityLabel(p)}
                </button>
              ))}
            </div>
            <span className="field__label mono" style={{ color: 'var(--fg-mute)' }}>
              {PRIORITY_HINTS[priority]}
            </span>
          </div>

          <button className="btn btn--primary" type="submit" disabled={busy}>
            {busy ? t('SUBMITTING…') : t('SUBMIT TICKET →')}
          </button>
        </div>
        </Draft>

        <div className="public__foot mono">
          <span>{verbatim('0815SOFTWARE · AGPL-3.0')}</span>
          <a href="/agent">{t('AGENT SIGN IN ↗')}</a>
        </div>
      </form>
    </div>
  );
}
