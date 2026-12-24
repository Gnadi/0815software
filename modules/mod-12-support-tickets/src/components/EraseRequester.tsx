import { useState, type ReactNode } from 'react';
import type { RequesterErasure } from '../../shared/types';
import { api, ApiError } from '../api';
import { t } from '../i18n';

const some = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * ERASE A REQUESTER (GDPR Art. 17) — first shows what is filed under the
 * address, then erases it. Two steps, because it cannot be undone and one
 * wrong letter is somebody else.
 */
export function EraseRequester({ onAuthLost, onErased }: { onAuthLost: () => void; onErased: () => void }) {
  const [email, setEmail] = useState('');
  const [found, setFound] = useState<{ email: string; report: RequesterErasure; done: boolean } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function ask(who: string, forGood: boolean) {
    setBusy(true);
    setError('');
    try {
      setFound({ email: who, report: await (forGood ? api.eraseRequester(who) : api.previewErasure(who)), done: forGood });
      if (forGood) {
        setEmail('');
        onErased();
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onAuthLost();
      setFound(null);
      setError(err instanceof ApiError && err.details.length > 0 ? err.details.map((d) => d.message).join(' · ') : err instanceof Error ? err.message : t('Request failed'));
    } finally {
      setBusy(false);
    }
  }

  const r = found?.report;
  const nothing = r !== undefined && r.tickets.length + r.messages + r.mails === 0;
  const line = (text: ReactNode) => <p className="resource__desc">{text}</p>;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void ask(email.trim(), false);
      }}
    >
      <h2 className="section-title mono">{t('ERASE A REQUESTER')}</h2>
      <p className="resource__desc">
        {t('For a request under Art. 17 GDPR. Name, address, every message on their tickets — the replies and notes of colleagues too — and all files go for good, and their status links stop working. References, times, status changes and rating scores stay, so the figures do not change. A ticket you have to keep as a business letter belongs in the document archive before you erase.')}
      </p>
      <label className="field" style={{ marginTop: 14 }}>
        <span className="field__label mono">{t('EMAIL ADDRESS OF THE REQUESTER')}</span>
        <input
          className="field__input"
          type="email"
          autoComplete="off"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setFound(null);
          }}
        />
      </label>
      {error && <div className="resource__error mono" role="alert">{error}</div>}
      {found && r && (
        <div role="status">
          {nothing && line(t('Nothing is filed under {email}.', { email: found.email }))}
          {!nothing &&
            line(
              `${found.done ? 'Erased' : t('Would be erased')}: ${[
                r.tickets.length > 0 && `${some(r.tickets.length, 'ticket')} (${r.tickets.join(', ')})`,
                r.messages > 0 && some(r.messages, 'message'),
                r.attachments > 0 && some(r.attachments, 'file'),
                r.ratings > 0 && some(r.ratings, t('rating comment')),
                r.mails > 0 && t('{mails} in the mailbox log', { mails: some(r.mails, 'entry', 'entries') }),
              ]
                .filter(Boolean)
                .join(', ')}.`,
            )}
          {r.other_tickets.length > 0 && line(`${found.done ? 'Their own words are gone from' : 'Only their own words go from'} tickets of others: ${r.other_tickets.join(', ')}.`)}
          {r.open.length > 0 && line(<strong>{t('Still being worked on: {value}. Resolve or close first — an erased ticket cannot be answered any more.', { value: r.open.join(', ') })}</strong>)}
          {r.still_named.length > 0 && line(t('Others wrote this address on {value}. That stays; read it and decide.', { value: r.still_named.join(', ') }))}
          {r.not_reached.length > 0 && (
            <>
              {line(t('Not reached from here:'))}
              <ul className="resource__desc">
                {r.not_reached.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
            </>
          )}
          {found.done && !nothing && line(t('Backups made before now still hold all of it: add a line to erasures.txt in the stack folder, so that a restore does not bring the person back.'))}
        </div>
      )}
      <div className="editbar">
        <button className="btn btn--ghost" type="submit" disabled={busy || email.trim() === ''}>
          {t('CHECK')}
        </button>
        {found && r && !found.done && !nothing && r.open.length === 0 && (
          <button className="btn btn--primary" type="button" disabled={busy} onClick={() => void ask(found.email, true)}>
            {t('ERASE ALL OF THIS FOR GOOD')}
          </button>
        )}
      </div>
    </form>
  );
}
