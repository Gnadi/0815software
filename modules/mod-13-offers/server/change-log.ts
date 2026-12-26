import type Database from 'better-sqlite3';
import type { Express, NextFunction, Request, Response } from 'express';

/**
 * Who changed what here: one row for every write that went through — the
 * person, the route, the record, and which fields were sent.
 *
 * The histories a module keeps beside its records (stages, approvals, ledger
 * lines) say what happened and stay the place to look. This is the floor under
 * them: a master-data edit, a deleted draft, a new department had no history,
 * and each such route had to remember to write one. Sitting behind the session
 * gate, this one cannot be forgotten by a route written tomorrow.
 *
 * Values are never kept — a second copy of a customer's address would be one
 * more to erase — only the names of the fields. Rows are only ever added.
 * People read it on the screen src/components/ChangeLog.tsx.
 *
 * Copy-in: identical in every module that has staff (GUARDED in
 * scripts/new-module.mjs); MOD-01's users are customers, whose acts its own
 * tables record.
 */

export interface ChangeLogOptions {
  db: Database.Database;
  /** The person behind the request, as the session gate left it. */
  actorOf: (res: Response) => string;
  /** Where the staff routes live; `/api` unless the module says otherwise. */
  base?: string;
  /** Routes, as `METHOD /path`, that calculate or show something and write nothing. */
  readOnly?: readonly string[];
  /** Who may read the log, in a module without server/access.ts (which holds it to `manage`). */
  mayRead?: (res: Response) => boolean;
}

/** They have a ledger of their own: sessions (auth.ts) and AI apps (mcp.ts). */
const OWN_LEDGER = /^\/(logout|login|sessions|mcp)(\/|$)/;
const FIELD = /^\w{1,60}$/;

/** What the path names, or — for something just created — the id it was given. */
function subjectOf(req: Request, body: unknown): string | null {
  const named = Object.values(req.params).filter((v): v is string => typeof v === 'string');
  if (named.length > 0) return named.join('/').slice(0, 200);
  if (typeof body !== 'object' || body === null) return null;
  const inside = [body, ...Object.values(body)] as { id?: unknown }[];
  for (const candidate of inside) {
    const id = typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate) ? candidate.id : undefined;
    if (typeof id === 'number' || typeof id === 'string') return String(id).slice(0, 200);
  }
  return null;
}

/** A moment asked for: null when none was, undefined when it is none. */
function instantOf(value: unknown): string | null | undefined {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(value)) return undefined;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

/** Mount it right after the session gate: what is above has not said who it is. */
export function mountChangeLog(app: Express, options: ChangeLogOptions): void {
  const { db, actorOf, base = '/api', mayRead = () => true } = options;
  const readOnly = new Set(options.readOnly ?? []);
  db.exec(`
    CREATE TABLE IF NOT EXISTS change_log (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      at      TEXT NOT NULL,
      actor   TEXT NOT NULL,
      route   TEXT NOT NULL,
      subject TEXT,
      fields  TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS change_log_no_update BEFORE UPDATE ON change_log
      BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS change_log_no_delete BEFORE DELETE ON change_log
      BEGIN SELECT RAISE(ABORT, 'change_log is append-only'); END;
  `);
  const insert = db.prepare('INSERT INTO change_log (at, actor, route, subject, fields) VALUES (?, ?, ?, ?, ?)');

  app.use(base, (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' || req.method === 'HEAD' || OWN_LEDGER.test(req.path)) {
      next();
      return;
    }
    let answer: unknown;
    const json = res.json.bind(res);
    res.json = (body: unknown) => {
      answer = body;
      return json(body);
    };
    // Written before the answer leaves, so whoever reads it finds the row.
    const end = res.end.bind(res) as (...args: unknown[]) => Response;
    let ended = false;
    res.end = ((...args: unknown[]) => {
      const path = (req.route as { path?: unknown } | undefined)?.path;
      if (!ended && res.statusCode < 400 && typeof path === 'string') {
        const route = `${req.method} ${path}`;
        const sent = typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) ? Object.keys(req.body as object) : [];
        try {
          if (!readOnly.has(route)) insert.run(new Date().toISOString(), actorOf(res), route, subjectOf(req, answer), JSON.stringify(sent.filter((f) => FIELD.test(f)).slice(0, 60)));
        } catch (err) {
          // The change itself is done; failing the answer now would invite a second one.
          console.error(`[change-log] ${route} was not recorded: ${(err as Error).message}`);
        }
      }
      ended = true;
      return end(...args);
    }) as typeof res.end;
    next();
  });

  app.get(`${base}/change-log`, (req, res) => {
    if (!mayRead(res)) return void res.status(403).json({ error: 'Not allowed' });
    const [limit, offset] = [Number(req.query.limit ?? 50), Number(req.query.offset ?? 0)];
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0) {
      return void res.status(422).json({ error: 'limit is 1 to 200, offset 0 or more' });
    }
    const [from, to] = [instantOf(req.query.from), instantOf(req.query.to)];
    if (from === undefined || to === undefined) return void res.status(422).json({ error: 'from and to are ISO timestamps' });
    const actor = typeof req.query.actor === 'string' && req.query.actor !== '' ? req.query.actor : null;
    // `at` is written by toISOString, so the text order is the order in time.
    const where = 'WHERE (@actor IS NULL OR actor = @actor) AND (@from IS NULL OR at >= @from) AND (@to IS NULL OR at < @to)';
    const asked = { actor, from, to };
    const { total } = db.prepare(`SELECT COUNT(*) AS total FROM change_log ${where}`).get(asked) as { total: number };
    const rows = db.prepare(`SELECT id, at, actor, route, subject, fields FROM change_log ${where} ORDER BY id DESC LIMIT @limit OFFSET @offset`).all({ ...asked, limit, offset }) as { fields: string }[];
    // Everyone in the log, not only on this page: the screen offers them to choose from.
    const actors = db.prepare('SELECT DISTINCT actor FROM change_log ORDER BY actor').pluck().all() as string[];
    res.json({ changes: rows.map((r) => ({ ...r, fields: JSON.parse(r.fields) as string[] })), total, limit, offset, actors });
  });
}
