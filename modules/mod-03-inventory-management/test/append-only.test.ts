import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { appendOnly } from '../server/append-only.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';

const make = () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE things (id INTEGER PRIMARY KEY);
    CREATE TABLE steps (id INTEGER PRIMARY KEY, thing_id INTEGER REFERENCES things(id) ON DELETE CASCADE, what TEXT, actor TEXT, state TEXT);
    INSERT INTO things VALUES (1); INSERT INTO steps VALUES (1, 1, 'made', 'ada@acme.test', 'open');
  `);
  return db;
};

it('stock movements stay as they were written, whoever asks the database', () => {
  const db = openDb(':memory:');
  seed(db);
  const all = () => db.prepare('SELECT * FROM movements').all();
  const before = all();
  expect(before.length).toBeGreaterThan(0);
  expect(() => db.exec('UPDATE movements SET quantity = quantity + 1')).toThrow('movements is append-only');
  expect(() => db.exec('DELETE FROM movements')).toThrow('movements is append-only');
  expect(all()).toEqual(before);
});

it('lets a state change, an erasure blank — to nothing else — and a parent take its rows along', () => {
  const db = make();
  appendOnly(db, { steps: { mayChange: ['state'], erasable: ['actor'], goesWith: ['things', 'thing_id'] } });
  expect(() => db.exec("UPDATE steps SET what = 'other'")).toThrow('append-only');
  expect(() => db.exec("UPDATE steps SET actor = 'eve@acme.test'")).toThrow('append-only');
  expect(() => db.exec('DELETE FROM steps')).toThrow('append-only');
  db.exec("UPDATE steps SET state = 'done'");
  db.exec("UPDATE steps SET actor = '(erased)'");
  expect(() => db.exec("UPDATE steps SET actor = 'ada@acme.test'")).toThrow('append-only');
  expect(db.prepare('SELECT * FROM steps').get()).toMatchObject({ what: 'made', actor: '(erased)', state: 'done' });
  db.exec('DELETE FROM things');
  expect(db.prepare('SELECT COUNT(*) FROM steps').pluck().get()).toBe(0);
});

it('covers a column added later, changes nothing at the next start, and refuses a name that is none', () => {
  const db = make();
  const rule = { steps: { mayChange: ['state'] } };
  const version = () => db.pragma('schema_version', { simple: true });
  appendOnly(db, rule);
  const first = version();
  appendOnly(db, rule);
  expect(version()).toBe(first);
  db.exec('ALTER TABLE steps ADD COLUMN reason TEXT');
  appendOnly(db, rule);
  expect(() => db.exec("UPDATE steps SET reason = 'x'")).toThrow('append-only');
  expect(() => appendOnly(db, { step: {} })).toThrow('no table step');
  expect(() => appendOnly(db, { steps: { erasable: ['name'] } })).toThrow('no column name');
});
