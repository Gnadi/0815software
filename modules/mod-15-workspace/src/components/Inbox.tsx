import { useCallback, useEffect, useState } from 'react';
import { accountApi, setBadge, type Inbox as InboxModel } from '../account-api';
import { Sheet } from './Sheet';
import { fmtDate } from '../when';
import { t } from '../i18n';

/**
 * "Waiting for you" — copy-in for both shells. Every module's inbox for this
 * person (server/account.ts collects them), oldest first. Tapping an entry
 * opens the record it is about, in the module it belongs to.
 */
export function Inbox({ onOpen, onClose }: { onOpen: (moduleId: string, path: string) => void; onClose: () => void }) {
  const [inbox, setInbox] = useState<InboxModel | null>(null);
  const [problem, setProblem] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await accountApi.inbox();
      setInbox(next);
      setBadge(next.count);
      setProblem('');
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t('Could not load what waits for you'));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Sheet className="sheet" label={t('Waiting for you')} onClose={onClose}>
      <div className="sheet__head">
        <h2 className="sheet__title mono">{inbox ? t('WAITING FOR YOU · {count}', { count: inbox.count }) : t('WAITING FOR YOU')}</h2>
        <button className="btn mono" onClick={() => void load()}>
          {t('REFRESH')}
        </button>
        <button className="btn mono" onClick={onClose} aria-label={t('Close')}>
          ✕
        </button>
      </div>
      {problem && <p className="sheet__problem mono">{problem}</p>}
      {inbox && inbox.items.length === 0 && inbox.unavailable.length === 0 && (
        <p className="sheet__empty mono">{t('NOTHING WAITS FOR YOU RIGHT NOW.')}</p>
      )}
      {inbox && (
        <ul className="inbox">
          {inbox.items.map((item) => (
            <li key={`${item.module}:${item.id}`}>
              <button className={`inbox__item tone--${item.tone}`} onClick={() => onOpen(item.module, item.href ?? '/')}>
                <span className="inbox__module mono">{item.label.toUpperCase()}</span>
                <span className="inbox__title">{item.title}</span>
                {item.detail && <span className="inbox__detail">{item.detail}</span>}
                {item.at && <span className="inbox__at mono">{fmtDate(item.at)}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {inbox && inbox.count > inbox.items.length && (
        <p className="sheet__empty mono">{t('AND {number} MORE IN THE MODULES THEMSELVES.', { number: inbox.count - inbox.items.length })}</p>
      )}
      {inbox && inbox.unavailable.length > 0 && (
        <p className="sheet__problem mono">
          {t('NOT ANSWERING: {modules} — THIS LIST MAY BE SHORT.', { modules: inbox.unavailable.map((u) => u.module).join(', ') })}
        </p>
      )}
    </Sheet>
  );
}
