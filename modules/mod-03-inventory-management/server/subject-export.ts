import { createHash, createHmac } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Express, Request, Response } from 'express';
import { peerCaller, type PeerTokens } from './peer-callers.js';

/**
 * Subject access (GDPR Art. 15 and 20): everything this module holds about one
 * person, for the operator who has to answer them — and for nobody else
 * (docs/SUBJECT-EXPORT.md). deploy/export-subject.mjs asks every module.
 *
 * What a table means for a person is the module's own knowledge and stands in
 * server/subject-rows.ts, one rule per table; this file is the same everywhere:
 * the routes, who may ask, how a person is recognised, and what is said about
 * what is NOT in the answer. Every column needs a decision there, or
 * test/subject-export.test.ts fails — a new column must neither go missing
 * from an answer in silence nor turn up in one by accident.
 *
 * A person is certain by address: the e-mail they gave, a PS-11 party the
 * operator names, an IBAN the operator names — and by what hangs on such a row.
 * A name is not certain: two people share one. Where only the name (or the
 * address inside a longer text) is found, the answer says WHERE, never what it
 * says there, and a human looks.
 */
export interface PersonTable {
  /** What the rows are, in words the person understands. */
  heading: string;
  /** Columns holding an e-mail address or sign-in name: the row is about whoever that is. */
  person?: string;
  /** Columns holding the PS-11 party. */
  party?: string;
  /** Columns holding a bank account. */
  iban?: string;
  /** Column → table (or `table.column`) it points at: about them when that row is. */
  via?: Record<string, string>;
  /** Columns naming who did it (`created_by`, or `created_by>users` for an id): theirs as an act, not about them. */
  by?: string;
  /** Columns that go into the answer. */
  show: string;
  /** Of an act only these — not the record it was done to, which is about somebody else. Default: ids, kinds and times. */
  acted?: string;
  /** Shown columns that can name somebody else: masked unless it is this person. `by` columns always are. */
  others?: string;
  /** Columns holding this person's name, by which the rest of the database is searched. */
  names?: string;
  /** Shown columns in which somebody typed what they liked: exported as written, and listed to be read first. */
  text?: string;
  /** Columns that stay out, each with the reason the answer gives. */
  omit?: Record<string, string>;
  /** Rows a human has to read first: listed, not exported — and with them what hangs on them (`via`). */
  hold?: { if: (row: Row) => boolean; why: string };
  /** A column's value as it goes out, where part of it is not this person's. */
  view?: Record<string, (value: unknown, isThem: (v: unknown) => boolean) => unknown>;
  /** The row carries a file: the column with its name, and the one with its bytes — or with where they lie, which `read` opens. */
  file?: { name: string; from: string; read?: (where: string) => Buffer | null };
}
/** A table that says nothing about a person, and why. A column that looks as if it did is named: it was looked at. */
export interface NoPerson {
  none: string;
  notPersonal?: string;
}
export type Row = Record<string, unknown>;
export interface SubjectRules {
  /** One sentence: what this module holds about people. It is what an empty answer means. */
  holds: string;
  tables: Record<string, PersonTable | NoPerson>;
  /** What this module cannot know or look into, said in every answer. */
  notes?: string[];
}

export interface Subject {
  subject: string;
  /** Other ways this person is known, as the operator gives them: address, IBAN or name. */
  also?: string[];
  parties?: number[];
}
interface Section {
  heading: string;
  table: string;
  basis: 'about them' | 'done by them';
  rows: Row[];
}
interface FileEntry {
  id: string;
  heading: string;
  name: string;
  bytes: number | null;
  sha256: string | null;
}
interface Check {
  heading: string;
  table: string;
  records: string[];
  why: string;
  field?: string;
}
export interface SubjectAnswer {
  module: string;
  subject: string;
  exported_at: string;
  holds: string;
  sections: Section[];
  files: FileEntry[];
  check_by_hand: Check[];
  left_out: { what: string; why: string }[];
}

/** The tables the copy-ins bring; a module without one of them simply has none. */
export const SHARED_TABLES: SubjectRules['tables'] = {
  sessions: {
    heading: 'Sign-ins to this module',
    person: 'actor',
    show: 'actor access ceiling created_at expires_at last_seen revoked_at revoked_by checked_at',
    others: 'revoked_by',
    omit: { id: 'a key to the session', link_kind: 'how the session is checked, not data about the person', link_data: 'a key to the session' },
  },
  change_log: {
    heading: 'Changes made in this module',
    by: 'actor',
    show: 'id at actor route subject fields',
    acted: 'id at actor route subject fields',
    // The record's id — which some routes give as an address.
    view: { subject: (v, isThem) => (typeof v === 'string' && v.includes('@') && !isThem(v) ? ANOTHER : v) },
  },
  mcp_settings: { none: 'one row of settings; who changed them is in mcp_settings_history', notPersonal: 'updated_by' },
  mcp_settings_history: { heading: 'Settings for AI apps changed', by: 'actor', show: 'id at actor change', acted: 'id at actor change' },
  mcp_keys: {
    heading: 'Keys for AI apps',
    person: 'actor',
    show: 'actor label scope created_at expires_at revoked_at revoked_by last_used_at level checked_at',
    others: 'revoked_by',
    omit: { id: 'names a key', mac: 'a check value of the key' },
  },
  mcp_calls: { heading: 'Calls by AI apps', person: 'actor', show: 'id at actor client tool ok status ms', omit: { key_id: 'names a key' } },
  notify_outbox: { none: 'notices on their way to PS-03, there for minutes; PS-03 answers for what was sent' },
  notify_cursors: { none: 'positions in tables' },
};

const ANOTHER = '(another person)';
/** Who did something can be no person at all — or, "(erased)", none any more. */
const MACHINE = /^(system|scheduler|admin|customer|requester|supplier|agent|import|auto|automatic|mail|shell|(mod|ps)-\d\d.*|MOD-\d\d.*|\(.*\))$/;
const words = (list: string | undefined): string[] => (list ?? '').split(/\s+/).filter((w) => w !== '');
const q = (name: string): string => `"${name}"`;
export const isPersonTable = (rule: PersonTable | NoPerson): rule is PersonTable => 'heading' in rule;

/** Case, width and spacing aside: what a person would call the same. */
const fold = (value: unknown): string => String(value).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const compact = (value: unknown): string => String(value).replace(/\s+/g, '').toUpperCase();

/** ISO 13616: the check digits, so that a customer number is not taken for an account. */
function isIban(value: string): boolean {
  const iban = compact(value);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  let rest = 0;
  for (const c of iban.slice(4) + iban.slice(0, 4)) for (const d of parseInt(c, 36).toString()) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

/** `text` as a whole word in a longer text — "Ada" is not in "Adapter", and a@x.at not in ba@x.at. */
function finder(text: string): RegExp {
  const literal = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  if (isIban(text)) return new RegExp([...fold(compact(text))].join('\\s*'), 'u');
  const name = fold(text);
  if (name.includes('@')) return new RegExp(`(?<![\\p{L}\\p{N}._%+-])${literal(name)}(?![\\p{L}\\p{N}-]|\\.[\\p{L}\\p{N}])`, 'u');
  const parts = name.split(' ').map(literal);
  // "Ada Lovelace", and "Lovelace, Ada" as a list writes it.
  const last = parts.length > 1 ? `|${parts.at(-1)},? ${parts.slice(0, -1).join(' ')}` : '';
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${parts.join(' ')}${last})(?![\\p{L}\\p{N}])`, 'u');
}

/** "requester_email" → "Requester email", "total_cents" → "Total (cents)". */
export function fieldName(column: string): string {
  const text = column.replace(/_cents$/, ' (cents)').replace(/_/g, ' ').replace(/\b(id|vat|iban|bic|po|sku)\b/g, (w) => w.toUpperCase());
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Stored JSON goes out as what it says, not as a string of it. */
function readable(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

export interface TableShape {
  columns: { name: string; type: string }[];
  key: string[];
}
/** Every table of the module, with its columns. Virtual tables come with shadow tables of their own; all are listed. */
export function tablesOf(db: Database.Database): Map<string, TableShape> {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
  return new Map(
    names.map((name) => {
      const columns = db.prepare('SELECT name, type, pk FROM pragma_table_info(?)').all(name) as { name: string; type: string; pk: number }[];
      return [name, { columns, key: columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name) }];
    }),
  );
}

/** The module's rules and the copy-ins' (which the module may override), for the tables that are there. */
export function rulesFor(rules: SubjectRules): SubjectRules['tables'] {
  return { ...SHARED_TABLES, ...rules.tables };
}

const recordOf = (shape: TableShape, row: Row): string => (shape.key.length > 0 ? shape.key.map((k) => row[k]) : [row._rowid]).join('/');

/**
 * Read-only: it collects, and what it could not decide it lists. `read` opens a
 * file of the answer; for that alone (`filesOnly`) nothing is hashed or searched.
 */
export function collectSubject(db: Database.Database, module: string, rules: SubjectRules, who: Subject, at: string, filesOnly = false): { answer: SubjectAnswer; read: (id: string) => Buffer | null } {
  const tables = tablesOf(db);
  const ruled = rulesFor(rules);
  const given = [who.subject, ...(who.also ?? [])].map((v) => v.trim()).filter((v) => v !== '');
  const ibans = new Set(given.filter(isIban).map(compact));
  // The subject itself is an address or sign-in name whatever it looks like; an extra value only with an @.
  const addresses = new Set(given.filter((v, i) => !isIban(v) && (i === 0 || v.includes('@'))).map(fold));
  const parties = JSON.stringify((who.parties ?? []).map(String));
  const isThem = (v: unknown): boolean => v !== null && v !== undefined && addresses.has(fold(v));
  db.function('subject_is', { deterministic: true }, (v: unknown) => (isThem(v) ? 1 : 0));
  db.function('subject_iban', { deterministic: true }, (v: unknown) => (v !== null && ibans.has(compact(v)) ? 1 : 0));

  /** Which rows of a table are about the person, by its key — asked once, whoever points at it. */
  const about = new Map<string, Map<string, Row>>();
  const select = (table: string, rule: PersonTable, where: string[], params: unknown[]): Map<string, Row> => {
    const shape = tables.get(table)!;
    // What stays out is asked for by its presence only: a password hash is never even read.
    const omitted = Object.keys(rule.omit ?? {});
    const keys = shape.key.length > 0 ? shape.key.map((k) => `${q(k)} AS ${q(k)}`) : ['rowid AS "_rowid"'];
    const shown = words(rule.show).filter((c) => !shape.key.includes(c)).map(q);
    const present = omitted.filter((c) => !shape.key.includes(c)).map((c) => `(${q(c)} IS NOT NULL AND ${q(c)} <> '') AS ${q(`_has_${c}`)}`);
    const rows = db.prepare(`SELECT ${[...keys, ...shown, ...present].join(', ')} FROM ${q(table)} WHERE ${where.join(' OR ')}`).all(...params) as Row[];
    return new Map(rows.map((row) => [recordOf(shape, row), row]));
  };
  const pointsAt = (target: string): string => {
    const [table, column = 'id'] = target.split('.') as [string, string?];
    return JSON.stringify([...aboutRows(table).values()].map((row) => String(row[column])));
  };
  const inList = (column: string): string => `CAST(${q(column)} AS TEXT) IN (SELECT value FROM json_each(?))`;
  function aboutRows(table: string): Map<string, Row> {
    const known = about.get(table);
    if (known) return known;
    // Set first: a table that points at itself, or two at each other, end here instead of never.
    about.set(table, new Map());
    const rule = ruled[table];
    if (!rule || !isPersonTable(rule) || !tables.has(table)) return about.get(table)!;
    const where = [...words(rule.person).map((c) => `subject_is(${q(c)})`), ...words(rule.iban).map((c) => `subject_iban(${q(c)})`)];
    const params: unknown[] = [];
    for (const c of words(rule.party)) {
      where.push(inList(c));
      params.push(parties);
    }
    for (const [column, target] of Object.entries(rule.via ?? {})) {
      where.push(inList(column));
      params.push(pointsAt(target));
    }
    if (where.length > 0) about.set(table, select(table, rule, where, params));
    return about.get(table)!;
  }

  const heldOf = new Map<string, Map<string, string>>();
  /** Which of these rows wait for a human, and why: by the table's own rule, or because what they hang on does. */
  function heldRows(table: string): Map<string, string> {
    const known = heldOf.get(table);
    if (known) return known;
    const held = new Map<string, string>();
    heldOf.set(table, held);
    const rule = ruled[table];
    if (!rule || !isPersonTable(rule)) return held;
    const parents = Object.entries(rule.via ?? {}).flatMap(([column, target]) => {
      const [parent, id = 'id'] = target.split('.') as [string, string?];
      return [...heldRows(parent)].map(([key, why]) => ({ column, value: String(aboutRows(parent).get(key)![id]), why }));
    });
    for (const [key, row] of aboutRows(table)) {
      const why = rule.hold?.if(row) === true ? rule.hold.why : parents.find((p) => String(row[p.column]) === p.value)?.why;
      if (why !== undefined) held.set(key, why);
    }
    return held;
  }

  const answer: SubjectAnswer = { module, subject: who.subject, exported_at: at, holds: rules.holds, sections: [], files: [], check_by_hand: [], left_out: (rules.notes ?? []).map((why) => ({ what: 'Not looked into', why })) };
  const readers = new Map<string, () => Buffer | null>();
  const names = new Map(given.map((v) => [fold(v), v]));

  for (const [table, rule] of Object.entries(ruled)) {
    if (!tables.has(table) || !isPersonTable(rule)) continue;
    const shape = tables.get(table)!;
    const rows = aboutRows(table);
    const byColumns = words(rule.by).map((b) => b.split('>') as [string, string?]);
    const theirs = (column: string, value: unknown): boolean => {
      const target = byColumns.find(([c]) => c === column)?.[1];
      return target === undefined ? isThem(value) : (JSON.parse(pointsAt(target)) as string[]).includes(String(value));
    };
    let masked = 0;
    const out = (row: Row, columns: string[]): Row =>
      Object.fromEntries(
        columns.map((c) => {
          let value = row[c];
          if ((byColumns.some(([b]) => b === c) || words(rule.others).includes(c)) && value !== null && value !== '' && !theirs(c, value) && !(typeof value === 'string' && MACHINE.test(value))) {
            masked += 1;
            value = ANOTHER;
          }
          const view = rule.view?.[c];
          return [fieldName(c), view ? view(readable(value), isThem) : readable(value)];
        }),
      );

    const held = heldRows(table);
    const free = [...rows].filter(([key]) => !held.has(key));
    for (const why of new Set(held.values())) answer.check_by_hand.push({ heading: rule.heading, table, records: [...held].filter(([, w]) => w === why).map(([key]) => key), why });
    if (free.length > 0) {
      answer.sections.push({ heading: rule.heading, table, basis: 'about them', rows: free.map(([, row]) => out(row, words(rule.show))) });
      for (const [column, why] of Object.entries(rule.omit ?? {})) {
        const count = free.filter(([, row]) => row[`_has_${column}`] === 1 || (shape.key.includes(column) && row[column] !== null)).length;
        if (count > 0) answer.left_out.push({ what: `${rule.heading}: ${fieldName(column)} (${count})`, why });
      }
      for (const column of words(rule.text)) {
        const records = free.filter(([, row]) => row[column] !== null && row[column] !== '' && row[column] !== '(erased)').map(([key]) => key);
        if (records.length > 0) answer.check_by_hand.push({ heading: rule.heading, table, field: fieldName(column), records, why: 'free text, in the answer as it was written: it may name other people' });
      }
    }
    if (rule.file) {
      const { name, from, read: open } = rule.file;
      for (const [key, row] of free) {
        const id = `${table}/${key}`;
        const stored = db.prepare(`SELECT ${q(from)} FROM ${q(table)} WHERE ${shape.key.map((k) => `${q(k)} = ?`).join(' AND ')}`).pluck();
        const load = (): Buffer | null => {
          const value = stored.get(...shape.key.map((k) => row[k]));
          return open && typeof value === 'string' ? open(value) : Buffer.isBuffer(value) ? value : null;
        };
        readers.set(id, load);
        const bytes = filesOnly ? null : load();
        answer.files.push({ id, heading: rule.heading, name: String(row[name] ?? id), bytes: bytes?.length ?? null, sha256: bytes ? createHash('sha256').update(bytes).digest('hex') : null });
        if (!bytes && !filesOnly) answer.check_by_hand.push({ heading: rule.heading, table, records: [key], field: fieldName(name), why: 'the file is not there: it was deleted, or look for it in the backup' });
      }
    }
    for (const row of rows.values()) {
      for (const c of [...words(rule.names), ...words(rule.person)]) {
        const value = row[c];
        // Two letters are in every text; an erased name is nobody's.
        if (typeof value === 'string' && fold(value).length >= 3 && value !== '(erased)' && !/^\d+$/.test(value)) names.set(fold(value), value.trim());
      }
    }

    if (byColumns.length > 0) {
      const where = byColumns.map(([c, target]) => (target === undefined ? `subject_is(${q(c)})` : inList(c)));
      const params = byColumns.filter(([, target]) => target !== undefined).map(([, target]) => pointsAt(target!));
      const acts = [...select(table, rule, where, params)].filter(([key]) => !rows.has(key));
      const columns = rule.acted ? words(rule.acted) : words(rule.show).filter((c) => byColumns.some(([b]) => b === c) || /^(id|number|ref|type|kind|event|action|decision|status|from_status|to_status|at|date)$|_(at|on|date|id)$/.test(c));
      if (acts.length > 0) answer.sections.push({ heading: rule.heading, table, basis: 'done by them', rows: acts.map(([, row]) => out(row, columns)) });
      // What they wrote themselves on a matter of somebody else's is theirs, too.
      const wrote = acts.filter(([, row]) => rule.hold?.if(row) === true).map(([key]) => key);
      if (wrote.length > 0) answer.check_by_hand.push({ heading: rule.heading, table, records: wrote, why: `written by them; ${rule.hold!.why}` });
    }
    if (masked > 0) answer.left_out.push({ what: `${rule.heading}: names of other people (${masked})`, why: 'the rights of others, Art. 15(4) GDPR' });
  }

  const read = (id: string): Buffer | null => readers.get(id)?.() ?? null;
  if (filesOnly) return { answer, read };

  // ── Where else the person may stand: in free text, or by name only ───────
  const terms = [...names].map(([folded, text]) => ({ text, address: addresses.has(folded) || isIban(text), find: finder(text) }));
  const found = (v: unknown): number => {
    if (typeof v !== 'string' || v === '') return -1;
    const folded = fold(v);
    return terms.findIndex((t) => t.find.test(folded));
  };
  db.function('subject_found', { deterministic: true }, (v: unknown) => found(v));
  for (const [table, shape] of tables) {
    const rule = ruled[table];
    const own = rule && isPersonTable(rule) ? rule : null;
    // Shadow tables of a search index hold the same words once more.
    const text = shape.columns.filter((c) => c.type === 'TEXT').map((c) => c.name);
    const known = new Set([...words(own?.person), ...words(own?.by).map((b) => b.split('>')[0]!), ...words(own?.others)]);
    const skip = aboutRows(table);
    for (const column of text) {
      const key = shape.key.length > 0 ? shape.key.map(q) : ['rowid AS "_rowid"'];
      const rows = db.prepare(`SELECT ${key.join(', ')}, subject_found(${q(column)}) AS _term${known.has(column) ? `, subject_is(${q(column)}) AS _is` : ''} FROM ${q(table)} WHERE _term >= 0`).all() as Row[];
      const byTerm = new Map<number, string[]>();
      for (const row of rows) {
        const record = recordOf(shape, row);
        if (row._is === 1 || skip.has(record)) continue;
        byTerm.set(row._term as number, [...(byTerm.get(row._term as number) ?? []), record]);
      }
      for (const [i, records] of byTerm) {
        const term = terms[i]!;
        answer.check_by_hand.push({
          heading: own?.heading ?? fieldName(table),
          table,
          field: fieldName(column),
          records,
          why: term.address ? `the text contains ${term.text}: the row is not theirs, what it says about them is` : `only the name "${term.text}" matches: it may be somebody else`,
        });
      }
    }
  }
  return { answer, read };
}

export interface SubjectExportOptions {
  db: Database.Database;
  /** Who may ask: only a caller listed with the scope `export` (peer-callers.ts). */
  tokens: PeerTokens;
  rules: SubjectRules;
  /** Keys the mark that stands for the person on the audit trail. */
  secret: string;
  audit: (event: { actor: string; action: string; resource: string }) => Promise<unknown>;
}

const MODULE_ID = 'mod-03-inventory-management';

/** Mount it above the session gate: the caller is the operator's script, and no signed-in person gets in here. */
export function mountSubjectExport(app: Express, { db, tokens, rules, secret, audit }: SubjectExportOptions): void {
  const listOf = (value: unknown): string[] => (value === undefined ? [] : [value].flat().filter((v): v is string => typeof v === 'string' && v.trim() !== ''));
  const ask = (req: Request, res: Response): { caller: string; who: Subject } | null => {
    res.setHeader('Cache-Control', 'no-store');
    const caller = peerCaller(tokens, req.headers['x-service-token'], 'export');
    if (caller === null) {
      res.status(401).json({ error: 'Service token required' });
      return null;
    }
    const [subject, ...more] = listOf(req.query.subject);
    const also = listOf(req.query.also);
    const parties = listOf(req.query.party);
    if (subject === undefined || more.length > 0) res.status(422).json({ error: 'subject is required, once' });
    else if (also.length > 20 || parties.length > 50 || [subject, ...also].some((v) => v.trim().length < 3 || v.length > 200)) res.status(422).json({ error: 'subject and also are 3 to 200 characters, at most 20 of them' });
    // What stands in place of an erased person is nobody's: it would bring all of them.
    else if ([subject, ...also].some((v) => /^\(.*\)$/.test(v.trim()))) res.status(422).json({ error: '"(erased)" is not a person' });
    else if (parties.some((p) => !/^[1-9]\d{0,14}$/.test(p))) res.status(422).json({ error: 'party is a PS-11 party id' });
    else return { caller, who: { subject: subject.trim(), also, parties: parties.map(Number) } };
    return null;
  };
  /** Who asked, and for whom as a mark: the trail must not become one more place that holds the address. */
  const record = (caller: string, action: string, subject: string): void => {
    const mark = createHmac('sha256', secret).update(`subject-export:${fold(subject)}`).digest('hex').slice(0, 16);
    // The module's own trail too, where it keeps one: PS-07 may not be there.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'change_log'").get()) {
      db.prepare('INSERT INTO change_log (at, actor, route, subject, fields) VALUES (?, ?, ?, ?, ?)').run(new Date().toISOString(), caller, action, `subject:${mark}`, '[]');
    }
    void audit({ actor: caller, action, resource: `subject:${mark}` });
  };

  app.get('/api/subject-export', (req, res) => {
    const asked = ask(req, res);
    if (!asked) return;
    const { answer } = collectSubject(db, MODULE_ID, rules, asked.who, new Date().toISOString());
    record(asked.caller, 'subject.exported', asked.who.subject);
    res.json(answer);
  });

  // The files one by one: a stack's worth of receipts does not fit into one answer.
  // Only what is in this person's answer, whatever id is asked for.
  app.get('/api/subject-export/file', (req, res) => {
    const asked = ask(req, res);
    if (!asked) return;
    const { answer, read } = collectSubject(db, MODULE_ID, rules, asked.who, new Date().toISOString(), true);
    const file = answer.files.find((f) => f.id === req.query.file);
    const bytes = file ? read(file.id) : null;
    if (!file || !bytes) return void res.status(404).json({ error: 'File not found' });
    record(asked.caller, 'subject.file_exported', asked.who.subject);
    res.status(200).set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment', 'X-Content-Type-Options': 'nosniff' }).send(bytes);
  });
}
