import { msg } from '../shared/i18n.js';
import type Database from 'better-sqlite3';
import { categoryLabel, type ProgramDetail, type ProgramRow, type ProgramStatus } from '../shared/types.js';
import { applicationsForProgram } from './applications.js';
import { DomainError, nowIso, requireRow } from './core.js';
import { likeTerm } from './applications.js';

interface ProgramStoredRow {
  id: number;
  name: string;
  funding_body: string;
  category: string;
  description: string | null;
  funding_rate: number;
  max_grant_cents: number;
  currency: string;
  application_deadline: string | null;
  status: ProgramStatus;
  created_at: string;
}

export interface ProgramInput {
  name: string;
  fundingBody: string;
  category: string;
  description: string | null;
  fundingRate: number;
  maxGrantCents: number;
  applicationDeadline: string | null;
  status: ProgramStatus;
  createdAt?: string;
}

export function getProgramRow(db: Database.Database, id: number): ProgramStoredRow {
  return requireRow(
    db.prepare('SELECT * FROM programs WHERE id = ?').get(id) as ProgramStoredRow | undefined,
    msg('Funding program'),
  );
}

function applicationCount(db: Database.Database, programId: number): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM applications WHERE program_id = ?')
    .get(programId) as { n: number };
  return row.n;
}

function toRow(db: Database.Database, program: ProgramStoredRow): ProgramRow {
  return toRowWith(program, applicationCount(db, program.id));
}

function toRowWith(program: ProgramStoredRow, count: number): ProgramRow {
  return {
    id: program.id,
    name: program.name,
    funding_body: program.funding_body,
    category: program.category,
    category_label: categoryLabel(program.category),
    description: program.description,
    funding_rate: program.funding_rate,
    max_grant_cents: program.max_grant_cents,
    currency: program.currency,
    application_deadline: program.application_deadline,
    status: program.status,
    application_count: count,
    created_at: program.created_at,
  };
}

export interface ProgramListOpts {
  status?: ProgramStatus;
  category?: string;
  search?: string;
}

function programWhere(opts: ProgramListOpts): { where: string; params: Record<string, unknown> } {
  const clauses: string[] = [];
  const params: Record<string, unknown> = {};
  const search = opts.search?.trim();
  if (search) {
    clauses.push('(name LIKE @s ESCAPE \'\\\' OR funding_body LIKE @s ESCAPE \'\\\')');
    params.s = likeTerm(search);
  }
  if (opts.status) {
    clauses.push('status = @status');
    params.status = opts.status;
  }
  if (opts.category) {
    clauses.push('category = @category');
    params.category = opts.category;
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

// The application count joined in, not counted once per programme.
const PROGRAM_SQL = `SELECT pr.*, (SELECT COUNT(*) FROM applications a WHERE a.program_id = pr.id) AS application_count
    FROM programs pr`;

const toRows = (rows: (ProgramStoredRow & { application_count: number })[]): ProgramRow[] => rows.map((p) => toRowWith(p, p.application_count));

/** Every matching programme — for the summary and the programme pickers. */
export function listPrograms(db: Database.Database, opts: ProgramListOpts = {}): ProgramRow[] {
  const { where, params } = programWhere(opts);
  return toRows(db.prepare(`${PROGRAM_SQL} ${where} ORDER BY status, name, id`).all(params) as (ProgramStoredRow & { application_count: number })[]);
}

/** One page of programmes, by status and name. */
export function listProgramsPage(
  db: Database.Database,
  opts: ProgramListOpts,
  page: { limit: number; offset: number },
): { programs: ProgramRow[]; total: number } {
  const { where, params } = programWhere(opts);
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM programs ${where}`).get(params) as { total: number };
  const rows = db
    .prepare(`${PROGRAM_SQL} ${where} ORDER BY status, name, id LIMIT @limit OFFSET @offset`)
    .all({ ...params, ...page }) as (ProgramStoredRow & { application_count: number })[];
  return { programs: toRows(rows), total };
}

export function programDetail(db: Database.Database, id: number): ProgramDetail {
  const program = getProgramRow(db, id);
  return { ...toRow(db, program), applications: applicationsForProgram(db, id) };
}

export function createProgram(db: Database.Database, input: ProgramInput): number {
  const info = db
    .prepare(
      `INSERT INTO programs
        (name, funding_body, category, description, funding_rate, max_grant_cents, currency, application_deadline, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'EUR', ?, ?, ?)`,
    )
    .run(
      input.name,
      input.fundingBody,
      input.category,
      input.description,
      input.fundingRate,
      input.maxGrantCents,
      input.applicationDeadline,
      input.status,
      input.createdAt ?? nowIso(),
    );
  return Number(info.lastInsertRowid);
}

export function updateProgram(db: Database.Database, id: number, input: ProgramInput): void {
  getProgramRow(db, id);
  db.prepare(
    `UPDATE programs SET
       name = ?, funding_body = ?, category = ?, description = ?,
       funding_rate = ?, max_grant_cents = ?, application_deadline = ?, status = ?
     WHERE id = ?`,
  ).run(
    input.name,
    input.fundingBody,
    input.category,
    input.description,
    input.fundingRate,
    input.maxGrantCents,
    input.applicationDeadline,
    input.status,
    id,
  );
}

/**
 * A program with applications cannot be hard-deleted — its applications
 * are our record and would be orphaned. Close/archive it instead (set
 * status = 'closed'). Only a program nobody has applied to can be removed.
 */
export function deleteProgram(db: Database.Database, id: number): void {
  const program = getProgramRow(db, id);
  const count = applicationCount(db, id);
  if (count > 0) {
    throw new DomainError(
      409,
      count === 1
        ? `${program.name} has 1 application and cannot be deleted — close it instead (set status to closed)`
        : `${program.name} has ${count} applications and cannot be deleted — close it instead (set status to closed)`,
    );
  }
  db.prepare('DELETE FROM programs WHERE id = ?').run(id);
}
