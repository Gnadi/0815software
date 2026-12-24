import { useCallback, useEffect, useRef, useState } from 'react';
import { fmtDateTime } from '../when';

/**
 * Who changed what, and when (copy-in; server/change-log.ts).
 *
 * The log names a route, a record and the fields that were sent. This screen
 * says it in words made from the route itself, so a route written tomorrow
 * reads as well as today's; the route stands below them, for whoever needs it
 * exactly. The server answers `manage` only — the module shows the entry in its
 * menu to nobody else.
 */

const PAGE = 50;

const TEXT = {
  en: {
    eyebrow: 'WHO DID WHAT',
    title: 'Change log',
    about: 'Every change made in this module, newest first: the person, the record and which fields were sent. What was in them is not kept.',
    person: 'Person',
    everyone: 'Everyone',
    from: 'From',
    to: 'To',
    when: 'When',
    what: 'What',
    record: 'Record',
    fields: 'Fields',
    loading: 'LOADING…',
    none: 'No changes yet.',
    noneFound: 'No changes for this choice.',
    of: 'OF',
    prev: '← PREV',
    next: 'NEXT →',
    pages: 'Pages',
    created: 'created',
    added: 'added',
    changed: 'changed',
    deleted: 'deleted',
    failed: (status: number) => `Request failed (${status})`,
  },
  de: {
    eyebrow: 'WER HAT WAS GETAN',
    title: 'Änderungsprotokoll',
    about: 'Jede Änderung in diesem Modul, die neueste zuerst: die Person, der Datensatz und welche Felder gesendet wurden. Ihr Inhalt wird nicht aufbewahrt.',
    person: 'Person',
    everyone: 'Alle',
    from: 'Von',
    to: 'Bis',
    when: 'Wann',
    what: 'Was',
    record: 'Datensatz',
    fields: 'Felder',
    loading: 'LÄDT…',
    none: 'Noch keine Änderungen.',
    noneFound: 'Keine Änderungen für diese Auswahl.',
    of: 'VON',
    prev: '← ZURÜCK',
    next: 'WEITER →',
    pages: 'Seiten',
    created: 'angelegt',
    added: 'hinzugefügt',
    changed: 'geändert',
    deleted: 'gelöscht',
    failed: (status: number) => `Anfrage fehlgeschlagen (${status})`,
  },
};

type Done = 'created' | 'added' | 'changed' | 'deleted';

/** End in an s and name one thing, or have no singular worth saying. */
const NOT_PLURAL = /(?:ss|us|is|goods|settings)$/;
const isPlural = (word: string): boolean => /s$/.test(word) && !NOT_PLURAL.test(word);
const singular = (word: string): string => (!isPlural(word) ? word : word.replace(/ies$|(ch|sh|x|ss)es$|s$/, (end, stem: string | undefined) => (end === 'ies' ? 'y' : (stem ?? ''))));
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

/** Tables keep a cell on one line; a route or thirty field names must wrap, or a phone cuts them off. */
const WRAPS = { whiteSpace: 'normal', overflowWrap: 'anywhere' } as const;

interface Change {
  id: number;
  at: string;
  actor: string;
  route: string;
  subject: string | null;
  fields: string[];
}

interface Page {
  changes: Change[];
  total: number;
  actors: string[];
}

class Lost extends Error {}

/** The start of a day as the reader's clock has it; `plus` days later. */
function startOf(day: string, plus = 0): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(y, m - 1, d + plus).toISOString();
}

interface Props<V> {
  onAuthLost: () => void;
  /** The screen that opens a record, by the collection its route names (`Described.record.of`). */
  records?: Record<string, (id: string) => V>;
  onOpen?: (view: V) => void;
  /** Where the module's staff routes live. */
  base?: string;
}

export function ChangeLog<V>({ onAuthLost, records = {}, onOpen, base = '/api' }: Props<V>) {
  const text = TEXT[document.documentElement.lang === 'de' ? 'de' : 'en'];
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  const [actor, setActor] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const latest = useRef(0);

  const load = useCallback(async () => {
    // The answer for the choice before must not land on top of this one.
    const mine = ++latest.current;
    try {
      const query = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
      if (actor) query.set('actor', actor);
      if (from) query.set('from', startOf(from));
      if (to) query.set('to', startOf(to, 1));
      const res = await fetch(`${base}/change-log?${query.toString()}`, { credentials: 'same-origin' });
      if (res.status === 401) throw new Lost();
      const body = (await res.json().catch(() => ({}))) as Page & { error?: string };
      if (!res.ok) throw new Error(body.error ?? text.failed(res.status));
      if (mine !== latest.current) return;
      setPage(body);
      setError('');
    } catch (err) {
      if (mine !== latest.current) return;
      if (err instanceof Lost) onAuthLost();
      else setError((err as Error).message);
    }
  }, [actor, base, from, offset, onAuthLost, text, to]);

  useEffect(() => void load(), [load]);

  const choose = (set: (value: string) => void) => (event: { target: { value: string } }) => {
    set(event.target.value);
    setOffset(0);
  };
  const last = page ? Math.min(offset + PAGE, page.total) : 0;

  return (
    <section className="resource">
      <header className="resource__head">
        <div>
          <p className="resource__eyebrow mono">{text.eyebrow}</p>
          <h1 className="resource__title">{text.title}</h1>
          <p className="resource__desc">{text.about}</p>
        </div>
      </header>
      <div className="toolbar">
        <label className="field">
          <span className="field__label">{text.person}</span>
          <select className="field__input" value={actor} onChange={choose(setActor)}>
            <option value="">{text.everyone}</option>
            {(page?.actors ?? []).map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label">{text.from}</span>
          <input className="field__input" type="date" value={from} max={to || undefined} onChange={choose(setFrom)} />
        </label>
        <label className="field">
          <span className="field__label">{text.to}</span>
          <input className="field__input" type="date" value={to} min={from || undefined} onChange={choose(setTo)} />
        </label>
      </div>
      {error && <p className="resource__error" role="alert">{error}</p>}
      {!page && !error && <p className="mono">{text.loading}</p>}
      {page && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{text.when}</th>
                <th>{text.person}</th>
                <th>{text.what}</th>
                <th>{text.record}</th>
                <th>{text.fields}</th>
              </tr>
            </thead>
            <tbody>
              {page.changes.length === 0 && (
                <tr>
                  <td className="table__empty" colSpan={5} data-label="">
                    {actor || from || to ? text.noneFound : text.none}
                  </td>
                </tr>
              )}
              {page.changes.map((change) => {
                const { what, part, done, record } = describeRoute(change.route, change.subject, base);
                const gone = done === 'deleted' && part === '';
                const open = record && !gone && Object.hasOwn(records, record.of) ? records[record.of] : undefined;
                return (
                  <tr key={change.id}>
                    <td className="mono">{fmtDateTime(change.at)}</td>
                    <td>{change.actor}</td>
                    <td style={WRAPS}>
                      {/* One child, so the phone's card keeps the route below the words. */}
                      <div>
                        {[part ? `${what}: ${part}` : what, done && text[done]].filter(Boolean).join(' ')}
                        <br />
                        <small className="mono">{change.route}</small>
                      </div>
                    </td>
                    <td>
                      {open && onOpen && record ? (
                        <button type="button" className="linklike" onClick={() => onOpen(open(record.id))}>
                          {`${what} ${change.subject}`}
                        </button>
                      ) : record ? (
                        `${what} ${change.subject}`
                      ) : (
                        (change.subject ?? '—')
                      )}
                    </td>
                    <td style={WRAPS}>{change.fields.length > 0 ? change.fields.join(', ').replaceAll('_', ' ') : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {page && page.total > PAGE && (
        <nav className="toolbar" aria-label={text.pages}>
          <button type="button" className="btn btn--ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            {text.prev}
          </button>
          <span className="mono">
            {offset + 1}–{last} {text.of} {page.total}
          </span>
          <button type="button" className="btn btn--ghost" disabled={last >= page.total} onClick={() => setOffset(offset + PAGE)}>
            {text.next}
          </button>
        </nav>
      )}
    </section>
  );
}
