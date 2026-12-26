import type Database from 'better-sqlite3';
import { DomainError } from './errors.js';
import type { FacetCount, IndexDocInput, SearchHit, SearchResult } from '../shared/types.js';
import { PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT } from './errors.js';

const norm = (t: string | null | undefined): string => (t ?? '').trim();

/** Turn a user query into a safe FTS5 MATCH expression (prefix match per term). */
function ftsQuery(q: string): string | null {
  const terms = q.match(/[\p{L}\p{N}]+/gu);
  if (!terms || terms.length === 0) return null;
  // Quoted: a bare AND, OR, NOT or NEAR is an FTS5 operator, and "Müller AND
  // Sohn" or a lone "OR" was a syntax error (500) instead of a search.
  return terms.map((t) => `"${t}"*`).join(' ');
}

/** Upsert a document into the index (delete-then-insert; FTS5 has no ON CONFLICT). */
export function indexDoc(db: Database.Database, input: IndexDocInput): void {
  const collection = norm(input.collection);
  const docId = norm(input.id);
  const tenant = norm(input.tenant);
  if (!collection || !docId) {
    throw new DomainError(422, 'Validation failed', [{ field: 'collection/id', message: 'are required' }]);
  }

  db.transaction(() => {
    remove(db, collection, docId, tenant);
    const info = db
      .prepare('INSERT INTO search (collection, doc_id, tenant, title, body) VALUES (?, ?, ?, ?, ?)')
      .run(collection, docId, tenant, norm(input.title), input.body ?? '');
    const rowid = Number(info.lastInsertRowid);
    db.prepare('INSERT INTO documents (rowid_ref, collection, doc_id, tenant) VALUES (?, ?, ?, ?)').run(rowid, collection, docId, tenant);
    for (const [key, value] of Object.entries(input.facets ?? {})) {
      db.prepare('INSERT INTO facets (rowid_ref, key, value) VALUES (?, ?, ?)').run(rowid, key, String(value));
    }
  })();
}

/** A document's row, found through `documents`: `search` itself could only be read from end to end. */
function remove(db: Database.Database, collection: string, docId: string, tenant: string): boolean {
  const row = db.prepare('DELETE FROM documents WHERE collection = ? AND doc_id = ? AND tenant = ? RETURNING rowid_ref').get(collection, docId, tenant) as { rowid_ref: number } | undefined;
  if (!row) return false;
  db.prepare('DELETE FROM search WHERE rowid = ?').run(row.rowid_ref);
  db.prepare('DELETE FROM facets WHERE rowid_ref = ?').run(row.rowid_ref);
  return true;
}

export function deleteDoc(db: Database.Database, collection: string, id: string, tenant?: string | null): boolean {
  return db.transaction(() => remove(db, norm(collection), norm(id), norm(tenant)))();
}

export interface SearchOptions {
  collection: string;
  q: string;
  tenant?: string | null;
  filters?: { key: string; value: string }[];
  limit?: number;
  offset?: number;
}

export function search(db: Database.Database, opts: SearchOptions): SearchResult {
  // Clamp defensively: a caller inside the process may pass a value the route
  // validator never saw, and NaN slips through `Math.min`/`Math.max` unchanged
  // to reach SQLite as an unbindable parameter.
  const limit = Number.isInteger(opts.limit) ? Math.min(Math.max(1, opts.limit as number), PAGE_MAX_LIMIT) : PAGE_DEFAULT_LIMIT;
  const offset = Number.isInteger(opts.offset) ? Math.max(0, opts.offset as number) : 0;
  const match = ftsQuery(opts.q);
  if (match === null) return { total: 0, hits: [], facets: [], limit, offset };

  const params: Record<string, unknown> = {
    q: match,
    collection: norm(opts.collection),
    tenant: norm(opts.tenant),
  };
  const clauses = ['search MATCH @q', 'collection = @collection', 'tenant = @tenant'];
  (opts.filters ?? []).forEach((f, i) => {
    params[`fk${i}`] = f.key;
    params[`fv${i}`] = f.value;
    clauses.push(`search.rowid IN (SELECT rowid_ref FROM facets WHERE key = @fk${i} AND value = @fv${i})`);
  });
  const where = clauses.join(' AND ');

  const total = (db.prepare(`SELECT COUNT(*) AS n FROM search WHERE ${where}`).get(params) as { n: number }).n;

  const rows = db
    .prepare(
      `SELECT rowid, collection, doc_id, title,
              snippet(search, 4, '[', ']', '…', 12) AS snippet,
              bm25(search) AS score
       FROM search WHERE ${where}
       ORDER BY score, rowid LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, limit, offset }) as {
    rowid: number;
    collection: string;
    doc_id: string;
    title: string;
    snippet: string;
    score: number;
  }[];

  // Equal scores are common (same words, same length), so `rowid` breaks the
  // tie — without it a hit can show on two pages or none. The page's facets
  // are read in one query, not one per hit.
  const facetsOf = new Map<number, Record<string, string>>();
  if (rows.length > 0) {
    const all = db
      .prepare('SELECT rowid_ref, key, value FROM facets WHERE rowid_ref IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(rows.map((r) => r.rowid))) as { rowid_ref: number; key: string; value: string }[];
    for (const f of all) {
      const facets = facetsOf.get(f.rowid_ref) ?? {};
      facets[f.key] = f.value;
      facetsOf.set(f.rowid_ref, facets);
    }
  }
  const hits: SearchHit[] = rows.map((r) => {
    const facets = facetsOf.get(r.rowid) ?? {};
    return {
      collection: r.collection,
      id: r.doc_id,
      title: r.title,
      // bm25 returns lower = better; expose a positive "higher is better" score.
      score: -r.score,
      snippet: r.snippet,
      facets,
    };
  });

  const facetRows = db
    .prepare(
      `SELECT key, value, COUNT(*) AS count FROM facets
       WHERE rowid_ref IN (SELECT rowid FROM search WHERE ${where})
       GROUP BY key, value ORDER BY count DESC, key, value LIMIT 50`,
    )
    .all(params) as FacetCount[];

  return { total, hits, facets: facetRows, limit, offset };
}
