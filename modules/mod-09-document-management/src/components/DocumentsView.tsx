import { useEffect, useState } from 'react';
import type { DocumentSummary, SearchHit } from '../../shared/types';
import { api, ApiError } from '../api';
import { formatDate } from '../format';
import { Snippet } from './Preview';
import { Pager } from './Pager';
import { t, tn, verbatim } from '../i18n';

const PAGE_SIZE = 50;

interface Props {
  onOpen: (id: number) => void;
  onAuthLost: () => void;
}

export function DocumentsView({ onOpen, onAuthLost }: Props) {
  const [documents, setDocuments] = useState<(DocumentSummary | SearchHit)[]>([]);
  const [tags, setTags] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const [offset, setOffset] = useState(0);
  // The plain list is paged; a search answers with its best matches, unpaged.
  const [total, setTotal] = useState<number | null>(null);

  // A new search or tag starts again at the first page.
  useEffect(() => setOffset(0), [search, tag]);

  useEffect(() => {
    // Debounced, and the previous request aborted, so typing neither fires
    // a query per keystroke nor lets an older answer land last.
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        // Words in the box search inside the files too; an empty box lists them.
        if (search.trim()) {
          const { hits } = await api.search(search, { tag: tag || undefined });
          if (controller.signal.aborted) return;
          setDocuments(hits);
          setTotal(null);
        } else {
          const page = await api.documents({ tag: tag || undefined }, { limit: PAGE_SIZE, offset }, controller.signal);
          if (controller.signal.aborted) return;
          setDocuments(page.documents);
          setTotal(page.total);
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) onAuthLost();
        else setError(err instanceof Error ? err.message : t('Failed to load'));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [search, tag, offset, onAuthLost]);

  useEffect(() => {
    void api.tags().then(({ tags: all }) => setTags(all)).catch(() => setTags([]));
  }, []);

  return (
    <>
      <div className="page__head">
        <div className="page__eyebrow mono">{verbatim('MOD-09')} · {t('ACROSS ALL YOUR MATTERS')}</div>
        <h1 className="page__title">{t('All Documents')}</h1>
        <p className="page__desc">
          {t('Every non-deleted document you can access. Search finds words in titles, tags and inside the files — PDFs, Word, Excel and OpenDocument files, text — best match first; put words in "quotes" for a phrase.')}
        </p>
      </div>

      {error && <div className="page__error mono" role="alert">{error}</div>}

      <div className="toolbar">
        <input aria-label={t('Search titles and contents')}
          className="field__input toolbar__search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('Search titles and contents…')}
        />
        <select aria-label={t('Tag')} className="field__input toolbar__select" value={tag} onChange={(e) => setTag(e.target.value)}>
          <option value="">{t('All tags')}</option>
          {tags.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
        {(search || tag) && (
          <button
            className="toolbar__clear mono"
            onClick={() => {
              setSearch('');
              setTag('');
            }}
          >
            {t('CLEAR')}
          </button>
        )}
        <span className="toolbar__count mono">{loading ? '…' : tn(total ?? documents.length, '{n} DOC', '{n} DOCS')}</span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Title')}</th>
              <th>{t('Matter')}</th>
              <th>{t('Tags')}</th>
              <th className="table__num">{t('Version')}</th>
              <th>{t('Updated')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {documents.length === 0 && (
              <tr>
                <td className="table__empty" colSpan={6}>
                  {t('NO DOCUMENTS')}
                </td>
              </tr>
            )}
            {documents.map((d) => (
              <tr key={d.id} className="table__row-link" onClick={() => onOpen(d.id)}>
                <td>
                  <button type="button" className="linklike">{d.title}</button>
                  {'snippet' in d && d.snippet && (
                    <div className="detail__hint">
                      <Snippet text={d.snippet} />
                    </div>
                  )}
                </td>
                <td className="mono">{d.matter_key}</td>
                <td>
                  {d.tags.map((name) => (
                    <span key={name} className="tag mono">
                      {name}
                    </span>
                  ))}
                </td>
                <td className="table__num">v{d.current_version}</td>
                <td className="mono">{formatDate(d.updated_at)}</td>
                <td className="table__arrow">→</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {total !== null && <Pager offset={offset} limit={PAGE_SIZE} total={total} onOffset={setOffset} />}
    </>
  );
}
