import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { Item, ItemStatus } from '../../shared/types';
import { useCan } from '../access';
import { api, ApiError } from '../api';
import { t, verbatim } from '../i18n';
import { fmtDate } from '../when';

const STATUS: Record<ItemStatus, string> = { open: t('OPEN'), done: t('DONE'), archived: t('ARCHIVED') };

/**
 * The example screen. It shows the pattern every screen should follow: the
 * server enforces access (server/access.ts), and the UI only HIDES what the
 * person cannot do (src/access.tsx: `useCan`, `<Can>`), so nobody is offered a
 * button that answers 403. Every text goes through `t()` (docs/LANGUAGES.md).
 * `itemId` comes from a link: a shell, a notification or the change log open
 * that one record.
 */
export function ItemsView({ itemId, onShowAll, onAuthLost }: { itemId?: number; onShowAll: () => void; onAuthLost: () => void }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');

  const canEdit = useCan('edit');
  const canManage = useCan('manage');

  const guard = useCallback(
    async (action: () => Promise<unknown>) => {
      setError('');
      try {
        await action();
        setItems(itemId === undefined ? (await api.items()).items : [(await api.item(itemId)).item]);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) onAuthLost();
        else setError(err instanceof ApiError ? err.message : t('Something went wrong'));
      }
    },
    [itemId, onAuthLost],
  );

  useEffect(() => {
    void guard(async () => undefined);
  }, [guard]);

  function create(event: FormEvent) {
    event.preventDefault();
    void guard(async () => {
      await api.createItem({ title, notes });
      setTitle('');
      setNotes('');
    });
  }

  return (
    <section>
      <header className="resource__head">
        <div>
          <div className="resource__eyebrow mono">{verbatim('{{N}}')} · {t('ITEMS')}</div>
          <h1 className="resource__title">{t('Items')}</h1>
        </div>
      </header>
      {error && <div className="resource__error mono" role="alert">{error}</div>}

      {itemId !== undefined && (
        <button className="btn" onClick={onShowAll}>
          {t('SHOW ALL ITEMS')}
        </button>
      )}
      {canEdit && itemId === undefined && (
        <form className="toolbar" onSubmit={create}>
          <input aria-label={t('Title')} className="field__input" placeholder={t('Title')} value={title} onChange={(e) => setTitle(e.target.value)} />
          <input aria-label={t('Notes')} className="field__input" placeholder={t('Notes')} value={notes} onChange={(e) => setNotes(e.target.value)} />
          <button className="btn btn--primary" type="submit" disabled={title.trim() === ''}>
            {t('ADD')}
          </button>
        </form>
      )}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>#</th>
              <th>{t('Title')}</th>
              <th>{t('Status')}</th>
              <th>{t('Updated')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items?.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={5}>
                  {t('Nothing here yet.')}
                </td>
              </tr>
            )}
            {items?.map((item) => (
              <tr key={item.id}>
                <td className="table__id mono">{item.id}</td>
                <td>
                  {item.title}
                  {item.notes && <div className="note-cell">{item.notes}</div>}
                </td>
                <td className="mono">{STATUS[item.status]}</td>
                <td className="mono">{fmtDate(item.updated_at)}</td>
                <td className="table__rowactions">
                  {canEdit && (
                    <button
                      className="rowbtn mono"
                      onClick={() => void guard(() => api.setStatus(item.id, item.status === 'done' ? 'open' : 'done'))}
                    >
                      {item.status === 'done' ? t('REOPEN') : t('DONE')}
                    </button>
                  )}
                  {canManage && (
                    <button className="rowbtn mono" onClick={() => void guard(() => api.archive(item.id))}>
                      {t('ARCHIVE')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
