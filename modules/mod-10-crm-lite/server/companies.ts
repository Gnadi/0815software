import type Database from 'better-sqlite3';
import { msg } from '../shared/i18n.js';
import type { Company, CompanyRow } from '../shared/types.js';
import { DomainError, nowIso, requireRow } from './domain.js';

/** A LIKE pattern that matches the term literally — see the ESCAPE clauses below. */
export function likeTerm(term: string): string {
  return `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

export interface CompanyInput {
  name: string;
  domain: string | null;
  notes: string | null;
  createdAt?: string;
}

export function getCompany(db: Database.Database, id: number): Company {
  return requireRow(
    db.prepare('SELECT * FROM companies WHERE id = ?').get(id) as Company | undefined,
    msg('Company'),
  );
}

/** One page of companies by name, with derived contact and deal counts. */
export function listCompanies(
  db: Database.Database,
  search: string | undefined,
  page: { limit: number; offset: number },
): { companies: CompanyRow[]; total: number } {
  const term = search?.trim();
  const where = term ? 'WHERE c.name LIKE @s ESCAPE \'\\\' OR c.domain LIKE @s ESCAPE \'\\\'' : '';
  const params = term ? { s: likeTerm(term) } : {};
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM companies c ${where}`).get(params) as { total: number };
  const companies = db
    .prepare(
      `SELECT c.*,
              (SELECT COUNT(*) FROM contacts k WHERE k.company_id = c.id) AS contact_count,
              (SELECT COUNT(*) FROM deals d WHERE d.company_id = c.id) AS deal_count
       FROM companies c
       ${where}
       ORDER BY c.name, c.id LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, ...page }) as CompanyRow[];
  return { companies, total };
}

/** Every company's id and name, whole — the pickers of the contact and deal forms. */
export function companyOptions(db: Database.Database): { id: number; name: string }[] {
  return db.prepare('SELECT id, name FROM companies ORDER BY name, id').all() as { id: number; name: string }[];
}

export function createCompany(db: Database.Database, input: CompanyInput): number {
  const info = db
    .prepare('INSERT INTO companies (name, domain, notes, created_at) VALUES (?, ?, ?, ?)')
    .run(input.name, input.domain, input.notes, input.createdAt ?? nowIso());
  return Number(info.lastInsertRowid);
}

export function updateCompany(db: Database.Database, id: number, input: CompanyInput): void {
  getCompany(db, id);
  db.prepare('UPDATE companies SET name = ?, domain = ?, notes = ? WHERE id = ?').run(
    input.name,
    input.domain,
    input.notes,
    id,
  );
}

/**
 * A company with contacts or deals cannot be deleted — reassign or clear
 * them first (409). Empty companies delete cleanly.
 */
export function deleteCompany(db: Database.Database, id: number): void {
  getCompany(db, id);
  const used = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM contacts WHERE company_id = @id) AS contacts,
              (SELECT COUNT(*) FROM deals WHERE company_id = @id) AS deals`,
    )
    .get({ id }) as { contacts: number; deals: number };
  if (used.contacts > 0 || used.deals > 0) {
    throw new DomainError(
      409,
      `Company has ${used.contacts} contact(s) and ${used.deals} deal(s) — reassign or clear them before deleting`,
    );
  }
  db.prepare('DELETE FROM companies WHERE id = ?').run(id);
}
