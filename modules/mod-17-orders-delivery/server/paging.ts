/**
 * `?limit=&offset=` for the list endpoints over tables that grow.
 *
 * A bad value is a 422, never clamped: a client asking for 500 rows and
 * silently getting 200 would read the 200 as "everything" and stop paging.
 * The caller turns `errors` into its own validation failure, so this file
 * stays the same in every module.
 */

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

export interface Page {
  limit: number;
  offset: number;
}

export interface PageResult<T> {
  rows: T[];
  /** Every row the filters match, not just this page. */
  total: number;
}

function whole(raw: unknown): number | null {
  // Digits only: Number('1e2'), Number(' 7 ') and Number('') would all pass a
  // plain Number.isInteger check, and a repeated parameter arrives as an array.
  if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw)) return null;
  return Number(raw);
}

export function readPage(query: Record<string, unknown>): { page: Page; errors: { field: string; message: string }[] } {
  const errors: { field: string; message: string }[] = [];
  let limit = DEFAULT_LIMIT;
  let offset = 0;
  if (query.limit !== undefined) {
    const n = whole(query.limit);
    if (n === null || n < 1 || n > MAX_LIMIT) {
      errors.push({ field: 'limit', message: `limit must be an integer from 1 to ${MAX_LIMIT}` });
    } else limit = n;
  }
  if (query.offset !== undefined) {
    const n = whole(query.offset);
    if (n === null) errors.push({ field: 'offset', message: 'offset must be a non-negative integer' });
    else offset = n;
  }
  return { page: { limit, offset }, errors };
}
