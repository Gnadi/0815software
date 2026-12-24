import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { MIGRATIONS, openDb } from '../server/db.js';
import { runMigrations } from '../server/migrations.js';
import { deleteDoc, indexDoc, search } from '../server/search.js';

const count = (db: Database.Database, table: string) => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();

it('replaces and deletes a document of an index from before `documents`', () => {
  const db = new Database(':memory:');
  runMigrations(db, MIGRATIONS.slice(0, 1));
  db.exec("INSERT INTO search VALUES ('c', '1', '', 'Alt', 'alter Text'), ('c', '1', 't', 'Mandant', 'x'), ('c', '2', '', 'Zwei', 'y')");
  db.exec("INSERT INTO facets VALUES (1, 'k', 'v')");
  runMigrations(db, MIGRATIONS);

  indexDoc(db, { collection: 'c', id: '1', title: 'Neu', body: 'neuer Text' });
  expect(search(db, { collection: 'c', q: 'alt' }).total).toBe(0);
  expect(search(db, { collection: 'c', q: 'neu' }).total).toBe(1);
  expect([count(db, 'search'), count(db, 'documents'), count(db, 'facets')]).toEqual([3, 3, 0]);
  expect(deleteDoc(db, 'c', '1', 't')).toBe(true);
  expect(deleteDoc(db, 'c', '1', 't')).toBe(false);
  expect([count(db, 'search'), count(db, 'documents')]).toEqual([2, 2]);
});

it('finds the version it replaces without reading the others', () => {
  const db = openDb(':memory:');
  const plan = db.prepare('EXPLAIN QUERY PLAN DELETE FROM documents WHERE collection = ? AND doc_id = ? AND tenant = ? RETURNING rowid_ref').all('c', '1', '') as { detail: string }[];
  expect(plan[0]!.detail).toMatch(/^SEARCH documents USING .*INDEX/);
});
