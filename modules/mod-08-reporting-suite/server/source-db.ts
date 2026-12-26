import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { msg } from '../shared/i18n.js';
import type { QueryResult } from '../shared/types.js';
import {
  checkReportSql,
  QUERY_POLICY,
  REPORT_VIEW_PREFIX,
  type PolicyOptions,
} from './query-policy.js';
import { QueryProcessError, runInProcess } from './query-process.js';

/**
 * The database being reported ON. Opened strictly READ-ONLY — this is
 * the hard backstop behind the SELECT-only validation: even if a write
 * statement somehow got past checkReportSql(), better-sqlite3 refuses to
 * run it on a { readonly: true } connection ("attempt to write a
 * readonly database").
 */
export function openSourceDb(path: string): Database.Database {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  // A read-only connection can't switch journal modes; leave the file's
  // own pragmas untouched. Report queries do not run on this handle but in a
  // process of their own (query-process.ts); it reads the catalog.
  return db;
}

export class QueryError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The source's PUBLISHED objects — the reporting contract, read from the
 * source's own catalog: objects of type `view` whose name starts with
 * `report_`. Lower-cased, because SQLite identifiers are case-insensitive and
 * the query scanner lower-cases what it finds.
 *
 * Views only, deliberately. The `report_` prefix is the convention a module
 * follows when it publishes; it is NOT the authorisation. A private TABLE
 * called `report_secrets` carries the prefix and is still private, so it must
 * not appear here — otherwise the prefix, which the source module controls
 * for its own convenience, would be the security boundary.
 *
 * The `_` in the prefix is a LIKE wildcard, hence the exact prefix test in JS.
 * This is THE one place the published set is computed; both the discovery
 * endpoint and the query policy read it, so the UI can never offer an object
 * the policy would refuse.
 */
export function publishedViews(db: Database.Database): Set<string> {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name`)
    .all() as { name: string }[];
  return new Set(
    rows.filter((r) => r.name.startsWith(REPORT_VIEW_PREFIX)).map((r) => r.name.toLowerCase()),
  );
}

/**
 * The policy to apply to a query against `db`, with the published set read
 * fresh from the catalog.
 *
 * REFRESH SEMANTICS: the catalog is read on every check, not snapshotted at
 * boot. Reading `sqlite_master` on an open handle is a cheap in-process
 * lookup, and it means a view the source module publishes in a migration is
 * usable the moment that module has migrated — no MOD-08 restart. The
 * consequence is that save-time and run-time validation can legitimately
 * disagree if the source's views change in between: a report saved against a
 * view that is later withdrawn starts failing at run time, visibly, in its run
 * history. That is intended — the source owns its contract.
 */
export function sourcePolicy(db: Database.Database, viewsOnly: boolean): PolicyOptions {
  if (!viewsOnly) return { viewsOnly: false };
  const published = publishedViews(db);
  return { viewsOnly: true, publishedObjects: published, resolves: (sql) => resolveAgainst(db, published, sql) };
}

/**
 * SQLite's own word on which objects a query names: it is prepared against an
 * empty database that holds a table for each published view and nothing else.
 * What the scanner in query-policy.ts overlooks — a grammar this large always
 * has one more way to name a table — fails here with "no such table".
 */
function resolveAgainst(db: Database.Database, published: ReadonlySet<string>, sql: string): string | null {
  const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
  const shape = new Database(':memory:');
  try {
    for (const name of published) {
      let columns: { name: string }[] = [];
      try {
        columns = db.prepare(`PRAGMA table_info(${quote(name)})`).all() as { name: string }[];
      } catch {
        // A published view that is broken in the source: not readable either way.
      }
      if (columns.length > 0) shape.exec(`CREATE TABLE ${quote(name)} (${columns.map((c) => quote(c.name)).join(', ')})`);
    }
    shape.prepare(sql);
    return null;
  } catch (err) {
    // Only an object that is not there is this check's business; a wrong
    // column is reported when the query runs, in the source's own words.
    const message = (err as Error).message;
    return /no such table/i.test(message) ? message.replace(/^.*no such table:\s*/i, '') : null;
  } finally {
    shape.close();
  }
}

/**
 * Introspect the source database: table names and, per table, its
 * column names. Used by the UI to help authors write queries. Uses the
 * read-only connection's own catalog — no user SQL involved.
 *
 * With `viewsOnly`, only the published views are listed: the source module's
 * private tables are none of an author's business, so they are not advertised
 * either. Same set the policy enforces, so the UI cannot offer an object the
 * policy would refuse — including a private table named `report_*`.
 */
export function describeSource(
  db: Database.Database,
  { viewsOnly = false, publishedObjects }: PolicyOptions = {},
): { table: string; columns: string[] }[] {
  const all = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
       ORDER BY name`,
    )
    .all() as { name: string }[];
  const published = viewsOnly ? (publishedObjects ?? publishedViews(db)) : null;
  const tables = published ? all.filter((t) => published.has(t.name.toLowerCase())) : all;
  return tables.map((t) => {
    const cols = db.prepare(`PRAGMA table_info(${JSON.stringify(t.name)})`).all() as {
      name: string;
    }[];
    return { table: t.name, columns: cols.map((c) => c.name) };
  });
}

/**
 * Validate and run a report query against the source, in a process of its own
 * that is killed when the time is up (server/query-process.ts), with a row
 * cap. Returns the columns and rows, flagging truncation. QueryError(422) for
 * a query the policy rejects and for any SQLite error (bad column, syntax, or
 * a write blocked by the read-only handle).
 */
export async function runReportQuery(
  db: Database.Database,
  sql: string,
  policy: PolicyOptions = {},
  /** Parameter values, bound by SQLite by name — never spliced into the SQL. */
  bind: Record<string, unknown> = {},
  maxRows: number = QUERY_POLICY.maxRows,
  timeoutMs: number = QUERY_POLICY.timeoutMs,
): Promise<QueryResult> {
  // A restricted policy that arrived without its published set gets one from
  // this very connection's catalog, so an execution path can never be checked
  // against an empty (or stale) allowed set by accident.
  const effective =
    policy.viewsOnly && !policy.publishedObjects ? sourcePolicy(db, true) : policy;
  const check = checkReportSql(sql, effective);
  if (!check.ok) {
    throw new QueryError(422, check.reason ?? 'Query rejected by policy');
  }
  let raw;
  try {
    raw = await runInProcess(resolve(db.name), sql, bind, maxRows, timeoutMs);
  } catch (err) {
    if (err instanceof QueryProcessError) throw new QueryError(422, err.message);
    throw err;
  }
  const { columns, truncated, elapsed_ms } = raw;
  const twice = duplicateColumn(columns);
  if (twice !== null) throw new QueryError(422, duplicateMessage(twice));
  const rows = raw.rows.map((r) => Object.fromEntries(columns.map((c, n) => [c, r[n]])) as QueryResult['rows'][number]);
  return { columns, rows, truncated, elapsed_ms };
}

/**
 * Two result columns of one name: a row is read by column name everywhere
 * from here on — table, CSV, Excel, pivot, chart — so the second would show
 * its value in the first one's place, and the first would be lost.
 */
function duplicateColumn(columns: string[]): string | null {
  return columns.find((c, i) => columns.indexOf(c) !== i) ?? null;
}
const duplicateMessage = (name: string): string =>
  msg(`Two columns are called "${name}" — name them apart with AS, e.g. a.name AS customer, b.name AS project`);

/** The same, told to the author when saving. Null when the query cannot be prepared: running it says why. */
export function duplicateColumnIn(db: Database.Database, sql: string): string | null {
  try {
    const twice = duplicateColumn(db.prepare(sql).columns().map((c) => c.name));
    return twice === null ? null : duplicateMessage(twice);
  } catch {
    return null;
  }
}

/**
 * The WHOLE result, or a refusal: for everything that adds rows up or hands
 * them on without a person looking at them. A pivot over the first 10,000 of
 * 12,000 rows shows a total like any other, only smaller.
 */
export async function runCompleteQuery(
  db: Database.Database,
  sql: string,
  policy: PolicyOptions,
  bind: Record<string, unknown>,
  maxRows: number = QUERY_POLICY.maxCompleteRows,
): Promise<QueryResult> {
  const result = await runReportQuery(db, sql, policy, bind, maxRows);
  if (result.truncated) {
    throw new QueryError(
      422,
      `The report returns more than ${maxRows.toLocaleString('en-US')} rows, and the rest would be missing here without a trace — group or filter in the query, or narrow its parameters`,
    );
  }
  return result;
}
