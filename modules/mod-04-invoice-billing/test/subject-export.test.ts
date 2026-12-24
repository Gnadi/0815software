import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../server/db.js';
import { collectSubject, fieldName, isPersonTable, rulesFor, tablesOf, type PersonTable, type Row, type SubjectAnswer, type SubjectRules } from '../server/subject-export.js';
import { subjectRules } from '../server/subject-rows.js';
import { seedForUpgrade, subjectApp } from './fixture.js';

/**
 * What this module answers when a person asks for their data (server/subject-export.ts).
 *
 * The answer is wrong in two ways nobody would notice: something is missing, or
 * somebody else is in it. So a person is put into every table that can hold
 * one, beside another person and a colleague, and the rules in
 * server/subject-rows.ts are held to the database as it is, column by column.
 *
 * Byte-identical in every module (copy-in); the rules are the module's own.
 */

const THEM = 'Grace.Subject@example.org';
const OTHER = 'someone.else@example.org';
const COLLEAGUE = 'colleague@example.org';
const PARTY = 4711;
const IBAN = 'DE89370400440532013000';
const AT = '2026-05-01T10:00:00.000Z';
const TOKEN = 'operator-token';
const CALLERS = [
  { id: 'operator', sha256: createHash('sha256').update(TOKEN).digest('hex'), scopes: ['export' as const] },
  { id: 'mod-15-workspace', sha256: createHash('sha256').update('shell-token').digest('hex'), scopes: ['read' as const, 'session' as const, 'transfer' as const] },
];
const words = (list = ''): string[] => list.split(/\s+/).filter((w) => w !== '');

let dir: string;
let db: Database.Database;
let audited: unknown[];
// A module that keeps files beside its database is told where.
const rulesIn: (dir: string) => SubjectRules = subjectRules;
const rules = () => rulesIn(dir);
const freshApp = (tokens: Parameters<typeof subjectApp>[1] = CALLERS) => subjectApp(db, tokens, dir, (event) => audited.push(event));

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'subject-'));
  db = openDb(':memory:');
  audited = [];
  freshApp(); // the tables the app itself brings: sessions, change log, AI apps
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('every column of the database', () => {
  // What a column about a person is usually called.
  const PERSONAL = /name$|mail|phone|address|street|iban|holder|contact|person|(^|_)actor|owner|_by$|user|birth|salary|assignee|approver|recipient|customer|requester/;

  it('is in the answer, or left out for a written reason', () => {
    const ruled = rulesFor(rules());
    const problems: string[] = [];
    for (const [table, { columns }] of tablesOf(db)) {
      const rule = ruled[table];
      if (!rule) {
        problems.push(`${table}: no rule`);
        continue;
      }
      if (!isPersonTable(rule)) {
        for (const { name } of columns) if (PERSONAL.test(name) && !words(rule.notPersonal).includes(name)) problems.push(`${table}.${name}: looks personal, and the table is said to hold nobody`);
        for (const name of words(rule.notPersonal)) if (!columns.some((c) => c.name === name)) problems.push(`${table}.${name}: is not there any more`);
        continue;
      }
      const decided = [...words(rule.show), ...Object.keys(rule.omit ?? {}), ...(rule.file ? [rule.file.from] : [])];
      for (const { name } of columns) if (!decided.includes(name)) problems.push(`${table}.${name}: neither shown nor left out with a reason`);
      const used = [...words(rule.person), ...words(rule.party), ...words(rule.iban), ...words(rule.by).map((b) => b.split('>')[0]!), ...words(rule.others), ...words(rule.names), ...words(rule.text), ...words(rule.acted), ...Object.keys(rule.via ?? {}), ...Object.keys(rule.view ?? {})];
      for (const name of used) if (!words(rule.show).includes(name)) problems.push(`${table}.${name}: used by the rule, but not in show`);
      for (const name of decided) if (!columns.some((c) => c.name === name)) problems.push(`${table}.${name}: is not there any more`);
      if (new Set(decided).size !== decided.length) problems.push(`${table}: a column is named twice`);
    }
    for (const table of Object.keys(rules().tables)) if (!tablesOf(db).has(table)) problems.push(`${table}: is not there any more`);
    expect(problems, 'decide in server/subject-rows.ts').toEqual([]);
  });

  it('is followed from a row about a person to what hangs on it', () => {
    const ruled = rulesFor(rules());
    /** Tables with rows about a person — by their own column or by what they hang on. */
    const about = (table: string): boolean => {
      const rule = ruled[table];
      return rule !== undefined && isPersonTable(rule) && (rule.person ?? rule.party ?? rule.iban ?? rule.via) !== undefined;
    };
    const loose = [...tablesOf(db).keys()].filter((table) => ruled[table] && !about(table)).flatMap((table) => {
      const rule = ruled[table]!;
      // Who did it is no link: that row is about somebody else.
      const acts = isPersonTable(rule) ? words(rule.by).map((b) => b.split('>')[0]) : [];
      const keys = db.prepare('SELECT "table" AS target, "from" AS name FROM pragma_foreign_key_list(?)').all(table) as { target: string; name: string }[];
      return keys.filter((k) => about(k.target) && !acts.includes(k.name)).map((k) => `${table}.${k.name}: points at ${k.target}, and the rule does not follow it`);
    });
    expect(loose, 'decide in server/subject-rows.ts').toEqual([]);
  });

  it('is asked for in tables the code creates later, too', () => {
    // A table made only when a peer is configured is not in this database, and would be missed on a customer's.
    const server = new URL('../server/', import.meta.url);
    const created = readdirSync(server)
      .filter((f) => f.endsWith('.ts') && !['seed.ts', 'source-db.ts'].includes(f))
      .flatMap((f) => [...readFileSync(new URL(f, server), 'utf8').matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1]!));
    expect(created.filter((table) => !rulesFor(rules())[table]), 'decide in server/subject-rows.ts').toEqual([]);
  });

  it('says in one sentence what the module holds about people', () => {
    expect(rules().holds.length).toBeGreaterThan(20);
  });
});

describe('a person in every table that can hold one', () => {
  let answer: SubjectAnswer;
  let ruled: [string, PersonTable][];
  const theirs: { table: string; rule: PersonTable; row: Row }[] = [];
  const FIRST = { S: 1000, O: 2000, A: 3000 } as const;

  beforeAll(() => {
    ruled = Object.entries(rulesFor(rules())).filter((e): e is [string, PersonTable] => isPersonTable(e[1]) && tablesOf(db).has(e[0]));
    // Rows as the rules see them; what the module's own constraints say about them is not the question.
    db.pragma('foreign_keys = OFF');
    db.pragma('ignore_check_constraints = ON');
    const shapes = tablesOf(db);
    /** The value a column gets: S is the person, O the other one, A the other one's row with an act of the person. */
    const value = (table: string, column: string, who: 'S' | 'O' | 'A', n: number): unknown => {
      const shape = shapes.get(table)!.columns;
      const at = shape.findIndex((c) => c.name === column);
      if (shape[at]!.type === 'BLOB') return Buffer.from(`${who}-${table}-${column}`);
      if (shape[at]!.type === 'TEXT' || shape[at]!.type === '') return `${who}${n}-${table}-${column}`;
      return FIRST[who] + n;
    };
    const put = (table: string, row: Row) => {
      // An id kept as text is '1000'; bound as a number it would be stored as '1000.0'.
      for (const { name, type } of shapes.get(table)!.columns) if (type === 'TEXT') row[name] = String(row[name]);
      const columns = Object.keys(row);
      db.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row));
    };
    for (const [table, rule] of ruled) {
      const columns = shapes.get(table)!.columns.map((c) => c.name);
      const paths = [
        ...words(rule.person).map((c) => (row: Row) => (row[c] = THEM.toUpperCase())),
        ...words(rule.party).map((c) => (row: Row) => (row[c] = PARTY)),
        ...words(rule.iban).map((c) => (row: Row) => (row[c] = 'de89 3704 0044 0532 0130 00')),
        ...Object.entries(rule.via ?? {}).map(([c, target]) => (row: Row) => {
          const [parent, column = 'id'] = target.split('.') as [string, string?];
          row[c] = value(parent, column, 'S', 0);
        }),
      ];
      const base = (who: 'S' | 'O' | 'A', n: number): Row => {
        const row = Object.fromEntries(columns.map((c) => [c, value(table, c, who, n)]));
        for (const c of words(rule.person)) row[c] = who === 'S' ? `s${n}.${table}@example.org` : `${n}.${table}.${OTHER}`;
        for (const [c, target] of Object.entries(rule.via ?? {})) {
          const [parent, column = 'id'] = target.split('.') as [string, string?];
          // The other one's row hangs on the other one's; the rest on rows that are not there — a table may allow one per parent.
          row[c] = who === 'O' ? value(parent, column, 'O', 0) : value(parent, column, 'A', (who === 'S' ? 100 : 200) + n);
        }
        for (const c of words(rule.others)) if (!words(rule.person).includes(c)) row[c] = COLLEAGUE;
        for (const b of words(rule.by)) {
          const [c, target] = b.split('>') as [string, string?];
          row[c] = target ? value(target, 'id', 'O', 0) : COLLEAGUE;
        }
        return row;
      };
      paths.forEach((apply, n) => {
        const row = base('S', n);
        apply(row);
        put(table, row);
        theirs.push({ table, rule, row });
      });
      put(table, base('O', 0));
      words(rule.by).forEach((b, n) => {
        const [c, target] = b.split('>') as [string, string?];
        const row = base('A', n);
        row[c] = target ? value(target, 'id', 'S', 0) : THEM;
        put(table, row);
      });
    }
    answer = collectSubject(db, 'this', rules(), { subject: THEM, also: [IBAN], parties: [PARTY] }, AT).answer;
  });

  it('comes out whole', () => {
    const missing: string[] = [];
    for (const { table, rule, row } of theirs) {
      const key = tablesOf(db).get(table)!.key.map((k) => row[k]).join('/');
      if (rule.hold?.if(row)) {
        if (!answer.check_by_hand.some((c) => c.table === table && c.records.includes(key))) missing.push(`${table} ${key}: held back and not said`);
        continue;
      }
      const text = JSON.stringify(answer.sections.filter((s) => s.table === table && s.basis === 'about them'));
      for (const column of words(rule.show)) {
        const masked = words(rule.by).some((b) => b.split('>')[0] === column) || words(rule.others).includes(column);
        if (!masked && !rule.view?.[column] && !text.includes(`${JSON.stringify(fieldName(column))}:${JSON.stringify(row[column])}`)) missing.push(`${table}.${column}`);
      }
      const named = answer.left_out.map((l) => l.what).join('\n');
      for (const column of Object.keys(rule.omit ?? {})) if (!named.includes(`${rule.heading}: ${fieldName(column)} (`)) missing.push(`${table}.${column}: left out and not said`);
      for (const column of words(rule.text)) if (!answer.check_by_hand.some((c) => c.table === table && c.field === fieldName(column) && c.records.includes(key))) missing.push(`${table}.${column}: free text and not said`);
      if (rule.file && !answer.files.some((f) => f.id === `${table}/${key}`)) missing.push(`${table}: the file`);
    }
    expect(missing).toEqual([]);
  });

  it('brings nobody else along, and no secret', () => {
    const text = JSON.stringify([answer.sections, answer.files]);
    expect(text).not.toContain(COLLEAGUE);
    expect(text.toLowerCase()).not.toContain(OTHER);
    expect(text.match(/"O\d-[^"]*"/g) ?? []).toEqual([]);
    for (const [table, rule] of ruled) {
      for (const column of Object.keys(rule.omit ?? {})) expect(text, `${table}.${column}`).not.toMatch(new RegExp(`"[SOA]\\d-${table}-${column}"`));
      // Of a record about somebody else, only what the person did to it.
      const acted = answer.sections.filter((s) => s.table === table && s.basis === 'done by them').flatMap((s) => s.rows);
      expect(acted.length, table).toBe(words(rule.by).length);
      const allowed = rule.acted ? words(rule.acted) : words(rule.show);
      for (const [, column] of JSON.stringify(acted).matchAll(new RegExp(`"A\\d-${table}-([^"]*)"`, 'g'))) expect(allowed, table).toContain(column);
    }
  });

  it('is found by name only as a place to look at, without what stands there', () => {
    // Any table with a text column that is no name of its own; one shows it for all.
    const free = [...tablesOf(db)].flatMap(([table, { columns, key }]) => {
      const rule = rulesFor(rules())[table] as PersonTable;
      const taken = [...key, ...words(rule.person), ...words(rule.by), ...words(rule.others)];
      return columns.filter((c) => c.type === 'TEXT' && !taken.includes(c.name)).map((c) => ({ table, column: c.name, columns }));
    });
    const { table, column, columns } = free[0]!;
    db.prepare(`INSERT INTO "${table}" VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((c) => (c.name === column ? 'Told by Hopper, Gracie: secret words' : c.type === 'TEXT' ? `x-${c.name}` : 9999)));
    const found = collectSubject(db, 'this', rules(), { subject: 'nobody@example.org', also: ['Gracie Hopper'] }, AT).answer;
    expect(found.sections).toEqual([]);
    expect(found.check_by_hand).toEqual([expect.objectContaining({ table, field: fieldName(column), why: expect.stringContaining('only the name') as string })]);
    expect(JSON.stringify(found)).not.toContain('secret words');
  });
});

describe('the demo data', () => {
  it('has no address the answer does not account for', async () => {
    const seeded = openDb(':memory:');
    const files = mkdtempSync(join(tmpdir(), 'subject-seed-'));
    try {
      await seedForUpgrade(seeded, files);
      const cells: { table: string; column: string; key: string; address: string }[] = [];
      for (const [table, { columns, key }] of tablesOf(seeded)) {
        for (const { name } of columns.filter((c) => c.type === 'TEXT')) {
          for (const row of seeded.prepare(`SELECT *, "${name}" AS _cell FROM "${table}"`).all() as Row[]) {
            for (const [address] of String(row._cell ?? '').matchAll(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g)) cells.push({ table, column: name, key: key.map((k) => row[k]).join('/'), address });
          }
        }
      }
      const lost: string[] = [];
      for (const address of [...new Set(cells.map((c) => c.address))]) {
        const { answer } = collectSubject(seeded, 'this', rulesIn(files), { subject: address }, AT);
        for (const cell of cells.filter((c) => c.address === address)) {
          const shown = answer.sections.some((s) => s.table === cell.table && JSON.stringify(s.rows).includes(address));
          const listed = answer.check_by_hand.some((c) => c.table === cell.table && c.records.includes(cell.key));
          if (!shown && !listed) lost.push(`${cell.table}.${cell.column} ${cell.key}: ${address}`);
        }
      }
      expect(lost).toEqual([]);
    } finally {
      rmSync(files, { recursive: true, force: true });
    }
  });
});

describe('how a person is recognised', () => {
  const small = new Database(':memory:');
  small.exec(`CREATE TABLE people (id INTEGER PRIMARY KEY, email TEXT, name TEXT, iban TEXT, party_id INTEGER, boss_id INTEGER);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)`);
  const people = { heading: 'People', person: 'email', iban: 'iban', party: 'party_id', via: { boss_id: 'people' }, names: 'name', show: 'id email name iban party_id boss_id' };
  const smallRules = { holds: 'People and what is noted about them.', tables: { people, notes: { none: 'notes on anything' } } };
  small.prepare('INSERT INTO people VALUES (1, ?, ?, ?, 7, 1), (2, NULL, ?, NULL, NULL, NULL)').run('Zoë.Müller-O’Hara@Example.org ', 'Zoë Müller-O’Hara', IBAN, 'Jo');
  const texts = ['asked zoë.müller-o’hara@example.org, who agreed', 'xzoë.müller-o’hara@example.org', 'zoë.müller-o’hara@example.org.uk', 'O’Hara', 'MÜLLER-O’HARA,  Zoë called', 'pay to DE89 3704 0044 0532 0130 00', 'Zoë Müller-O’Haras'];
  texts.forEach((text, i) => small.prepare('INSERT INTO notes VALUES (?, ?)').run(i + 1, text));
  const collect = (subject: string, more = {}) => collectSubject(small, 'this', smallRules, { subject, ...more }, AT).answer;
  const ids = (answer: SubjectAnswer) => answer.sections.flatMap((s) => s.rows.map((r) => r.ID));

  it('by address whatever its case, by party, by account — and never by name', () => {
    expect(ids(collect('ZOË.MÜLLER-O’HARA@example.ORG'))).toEqual([1]);
    expect(ids(collect('x@example.org', { parties: [7] }))).toEqual([1]);
    expect(ids(collect('x@example.org', { also: ['DE89 3704 0044 0532 0130 00'] }))).toEqual([1]);
    expect(ids(collect('x@example.org', { also: ['Zoë Müller-O’Hara'] }))).toEqual([]);
    // Wrong check digits are a number like any other, not an account.
    expect(ids(collect('x@example.org', { also: ['DE88370400440532013000'] }))).toEqual([]);
  });

  it('in a longer text by the whole address, name or account only', () => {
    const { check_by_hand } = collect('zoë.müller-o’hara@example.org', { also: [IBAN] });
    expect(check_by_hand.map((c) => [c.table, c.records, c.why.slice(0, 17)])).toEqual([
      ['notes', ['1'], 'the text contains'],
      ['notes', ['5'], 'only the name "Zo'],
      ['notes', ['6'], 'the text contains'],
    ]);
  });
});

describe('who may ask', () => {
  const ask = (app: ReturnType<typeof freshApp>, token?: string, path = '/api/subject-export') => {
    const r = request(app).get(path).query({ subject: THEM });
    return token === undefined ? r : r.set('X-Service-Token', token);
  };

  it('the operator, and no module, shared token or signed-in person', async () => {
    expect((await ask(freshApp(), TOKEN)).status).toBe(200);
    for (const path of ['/api/subject-export', '/api/subject-export/file']) {
      expect((await ask(freshApp(), undefined, path)).status).toBe(401);
      expect((await ask(freshApp(), 'shell-token', path)).status).toBe(401);
      expect((await ask(freshApp('shared'), 'shared', path)).status).toBe(401);
      expect((await ask(freshApp(undefined), 'anything', path)).status).toBe(401);
    }
  });

  it('gives a file only with the person it belongs to', async () => {
    const { body } = await request(freshApp()).get('/api/subject-export').query({ subject: THEM, party: PARTY, also: IBAN }).set('X-Service-Token', TOKEN);
    const files = (body as SubjectAnswer).files.filter((f) => f.sha256 !== null);
    for (const file of files) {
      const get = (subject: string) => request(freshApp()).get('/api/subject-export/file').query({ subject, party: subject === THEM ? PARTY : 1, also: subject === THEM ? IBAN : [], file: file.id }).set('X-Service-Token', TOKEN).buffer(true).parse((res, done) => {
        const parts: Buffer[] = [];
        res.on('data', (part: Buffer) => parts.push(part)).on('end', () => done(null, Buffer.concat(parts)));
      });
      const mine = await get(THEM);
      expect(mine.status, file.id).toBe(200);
      expect(createHash('sha256').update(mine.body as Buffer).digest('hex')).toBe(file.sha256);
      expect((await get('nobody@example.org')).status, file.id).toBe(404);
    }
  });

  it('refuses a question it cannot answer', async () => {
    for (const query of [{}, { subject: ' ' }, { subject: 'ab' }, { subject: ['a@x.at', 'b@x.at'] }, { subject: THEM, party: 'x' }, { subject: THEM, also: 'z' }, { subject: '(erased)' }, { subject: THEM, also: '(erased)' }]) {
      expect((await request(freshApp()).get('/api/subject-export').query(query).set('X-Service-Token', TOKEN)).status, JSON.stringify(query)).toBe(422);
    }
  });

  it('writes down who asked, not for whom — and changes nothing else', async () => {
    const app = freshApp();
    const dump = () => JSON.stringify([...tablesOf(db).keys()].filter((t) => t !== 'change_log').map((t) => db.prepare(`SELECT * FROM "${t}"`).all()));
    const log = () => (tablesOf(db).has('change_log') ? (db.prepare('SELECT * FROM change_log ORDER BY id').all() as Row[]) : []);
    const [before, logged] = [dump(), log().length];
    audited = [];
    await ask(app, TOKEN);
    expect(dump()).toBe(before);
    const trail = [...audited, ...log().slice(logged)];
    expect(audited).toMatchObject([{ actor: 'operator', action: 'subject.exported', resource: expect.stringMatching(/^subject:[0-9a-f]{16}$/) }]);
    expect(JSON.stringify(trail).toLowerCase()).not.toContain('grace');
    if (tablesOf(db).has('change_log')) expect(log().length).toBe(logged + 1);
  });
});
