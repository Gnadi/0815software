import type { Request, Response } from 'express';

/**
 * `?limit=&offset=` for list endpoints over tables that grow.
 *
 * A list that returns every row is fine on day one and a multi-megabyte
 * response, a blocked event loop and a frozen screen a few years in. Every
 * growing list therefore pages, the same way in every module: default 50,
 * at most 200, and a value outside that is a 422 — clamping it silently
 * would hand a script that asked for 1000 rows a short page it cannot tell
 * from the end of the list.
 */
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

export interface Page {
  limit: number;
  offset: number;
}

function nonNegativeInt(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** The page a request asks for, or the reason it is malformed. */
export function parsePage(query: Request['query']): Page | { error: string } {
  let limit = DEFAULT_LIMIT;
  let offset = 0;
  if (query.limit !== undefined && query.limit !== '') {
    const n = nonNegativeInt(query.limit);
    if (n === null || n < 1 || n > MAX_LIMIT) {
      return { error: `limit must be an integer between 1 and ${MAX_LIMIT}` };
    }
    limit = n;
  }
  if (query.offset !== undefined && query.offset !== '') {
    const n = nonNegativeInt(query.offset);
    if (n === null) return { error: 'offset must be a non-negative integer' };
    offset = n;
  }
  return { limit, offset };
}

/** `parsePage`, answering the 422 itself; `null` means the response is sent. */
export function pageOr422(req: Request, res: Response): Page | null {
  const page = parsePage(req.query);
  if ('error' in page) {
    res.status(422).json({ error: page.error });
    return null;
  }
  return page;
}
