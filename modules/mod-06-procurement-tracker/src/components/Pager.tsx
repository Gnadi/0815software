import { t } from '../i18n';

/** Prev / Next under a paged list, with where the page sits in the total. */
export function Pager({
  offset,
  limit,
  total,
  onOffset,
}: {
  offset: number;
  limit: number;
  total: number;
  onOffset: (offset: number) => void;
}) {
  if (total <= limit && offset === 0) return null;
  const last = Math.min(offset + limit, total);
  return (
    <div className="toolbar" style={{ justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8, marginTop: 14 }}>
      <span className="toolbar__count mono">
        {t('{first}–{last} OF {total}', { first: Math.min(offset + 1, total), last, total })}
      </span>
      <button className="btn" disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - limit))}>
        {t('← PREV')}
      </button>
      <button className="btn" disabled={last >= total} onClick={() => onOffset(offset + limit)}>
        {t('NEXT →')}
      </button>
    </div>
  );
}
