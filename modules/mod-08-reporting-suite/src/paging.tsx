import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from './i18n';

/** The server's default and this screen's page size (server/paging.ts). */
export const PAGE_SIZE = 50;

export interface PageRequest {
  limit: number;
  offset: number;
}

/** `value`, 300 ms after it last changed — one request per pause in typing, not per key. */
export function useDebounced<T>(value: T, ms = 300): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/**
 * One page of a server-paged list. `filterKey` names everything the list is
 * narrowed by: when it changes the list goes back to page 1, since offset 150
 * of a different result set means nothing. A newer request aborts the older
 * one, so a slow answer for the previous filter cannot land on top of the
 * current one.
 */
export function usePagedList<T>(
  fetchPage: (page: PageRequest, signal: AbortSignal) => Promise<{ items: T[]; total: number }>,
  filterKey: string,
  onError: (err: unknown) => void,
) {
  const [items, setItems] = useState<T[] | null>(null);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [key, setKey] = useState(filterKey);
  const inFlight = useRef<AbortController | null>(null);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const errorRef = useRef(onError);
  errorRef.current = onError;

  if (key !== filterKey) {
    setKey(filterKey);
    setOffset(0);
  }

  const reload = useCallback(async () => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    try {
      const page = await fetchRef.current({ limit: PAGE_SIZE, offset }, controller.signal);
      if (controller.signal.aborted) return;
      setItems(page.items);
      setTotal(page.total);
    } catch (err) {
      if (!controller.signal.aborted) errorRef.current(err);
    }
    // `key` is a dependency so that a filter change refetches even when the
    // offset was already 0.
  }, [offset, key]);

  useEffect(() => {
    void reload();
    return () => inFlight.current?.abort();
  }, [reload]);

  return { items, total, offset, setOffset, reload };
}

interface PagerProps {
  offset: number;
  total: number;
  onChange: (offset: number) => void;
  limit?: number;
}

/** Prev / Next and "x–y of total"; hidden while everything fits on one page. */
export function Pager({ offset, total, onChange, limit = PAGE_SIZE }: PagerProps) {
  if (total <= limit && offset === 0) return null;
  const first = total === 0 ? 0 : offset + 1;
  const last = Math.min(offset + limit, total);
  return (
    <nav className="pager" aria-label={t('Pages')}>
      <button type="button" className="pager__btn mono" disabled={offset === 0} onClick={() => onChange(Math.max(0, offset - limit))}>
        {t('← PREV')}
      </button>
      <span className="pager__info mono">
        {t('{first}–{last} OF {total}', { first, last, total })}
      </span>
      <button type="button" className="pager__btn mono" disabled={last >= total} onClick={() => onChange(offset + limit)}>
        {t('NEXT →')}
      </button>
    </nav>
  );
}
