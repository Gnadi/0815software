/**
 * A route of this module in words (copy-in): what the change log shows
 * (`src/components/ChangeLog.tsx`). They come from the route itself, so one
 * written tomorrow reads as well as today's. English, like every key; for the
 * other languages `scripts/messages.mjs` asks for each word of each route.
 */

export type Done = 'created' | 'added' | 'changed' | 'deleted';

/** End in an s and name one thing, or have no singular worth saying. */
const NOT_PLURAL = /(?:ss|us|is|goods|settings)$/;
const isPlural = (word: string): boolean => /s$/.test(word) && !NOT_PLURAL.test(word);
const singular = (word: string): string => (!isPlural(word) ? word : /^(?:tranche|cache)s$/.test(word) ? word.slice(0, -1) : word.replace(/ies$|(ch|sh|x|ss)es$|s$/, (end, stem: string | undefined) => (end === 'ies' ? 'y' : (stem ?? ''))));
const ACRONYM = /^(?:rfq|po|sla|sku|vat|id|ai|mfa)$/;
const words = (segments: string[]): string =>
  segments
    .flatMap((s) => singular(s).split(/[-_]/))
    .map((w) => (ACRONYM.test(w) ? w.toUpperCase() : w))
    .join(' ');

export interface Described {
  /** What was touched: "Invoice". */
  what: string;
  /** Which part of it, or what was asked of it: "payment", "finalize". */
  part: string;
  done: Done | null;
  /** The collection the route names (`invoices`, `leave/requests`) and the record in it. */
  record: { of: string; id: string } | null;
}

/** `POST /api/invoices/:id/payments` on `12` → Invoice 12, payment, added. */
export function describeRoute(route: string, subject: string | null, base = '/api'): Described {
  const [method = '', path = ''] = route.split(' ', 2);
  let segments = (path.startsWith(`${base}/`) ? path.slice(base.length) : path).split('/').filter(Boolean);
  let ids = subject === null ? [] : subject.split('/');
  // One route for many kinds (`/api/:resource/:id`): the first name is the kind.
  if (segments[0]?.startsWith(':') && ids.length > 0) {
    segments = [ids[0]!, ...segments.slice(1)];
    ids = ids.slice(1);
  }
  const at = segments.findIndex((s) => s.startsWith(':'));
  const named = at >= 0;
  let of = named ? segments.slice(0, at) : segments;
  let rest = named ? segments.slice(at + 1).filter((s) => !s.startsWith(':')) : [];
  const endsInName = segments.at(-1)?.startsWith(':') ?? false;
  const last = segments.at(-1) ?? '';
  // `/timer/start`, `/goods-issues/cancel`: the last word is what was asked for.
  if (!named && method === 'POST' && of.length > 1 && !isPlural(last)) [of, rest] = [of.slice(0, -1), [last]];

  const adds = method === 'POST' && !endsInName && isPlural(last);
  const done: Done | null = method === 'DELETE' ? 'deleted' : method !== 'POST' ? 'changed' : !adds ? null : named ? 'added' : 'created';
  const what = words(of);
  const known = ids[0] !== undefined && ids[0] !== '' && (named || rest.length === 0);
  return {
    what: what.charAt(0).toUpperCase() + what.slice(1),
    part: words(rest),
    done,
    record: known ? { of: of.join('/'), id: ids[0]! } : null,
  };
}
