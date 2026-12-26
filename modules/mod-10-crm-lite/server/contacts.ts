import type Database from 'better-sqlite3';
import { msg } from '../shared/i18n.js';
import { businessDate } from './business-date.js';
import type { Contact, ContactRow } from '../shared/types.js';
import { getCompany } from './companies.js';
import { nowIso, requireRow } from './domain.js';
import { likeTerm } from './companies.js';

export interface ContactInput {
  name: string;
  email: string | null;
  phone: string | null;
  title: string | null;
  companyId: number | null;
  createdAt?: string;
}

export function getContact(db: Database.Database, id: number): Contact {
  return requireRow(
    db.prepare('SELECT * FROM contacts WHERE id = ?').get(id) as Contact | undefined,
    msg('Contact'),
  );
}

/**
 * Today's date as YYYY-MM-DD in the business time zone (used to classify
 * follow-ups as overdue). Not the UTC day, which is still yesterday until
 * 01:00/02:00.
 */
export function today(): string {
  return businessDate();
}

/**
 * Contacts by name, with derived deal and open follow-up counts. Without
 * `page`, every match (one company's contacts); the contact list passes one.
 */
export function listContacts(
  db: Database.Database,
  opts: { search?: string; companyId?: number } = {},
  page?: { limit: number; offset: number },
): { contacts: ContactRow[]; total: number } {
  const term = opts.search?.trim();
  const where: string[] = [];
  const params: Record<string, unknown> = { today: today() };
  if (term) {
    where.push('(k.name LIKE @s ESCAPE \'\\\' OR k.email LIKE @s ESCAPE \'\\\' OR k.title LIKE @s ESCAPE \'\\\')');
    params.s = likeTerm(term);
  }
  if (opts.companyId) {
    where.push('k.company_id = @companyId');
    params.companyId = opts.companyId;
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const contacts = db
    .prepare(
      `SELECT k.*, c.name AS company_name,
              (SELECT COUNT(*) FROM deals d WHERE d.primary_contact_id = k.id) AS deal_count,
              (SELECT COUNT(*) FROM activities a
                 WHERE a.contact_id = k.id AND a.due_date IS NOT NULL AND a.done = 0) AS open_followup_count
       FROM contacts k
       LEFT JOIN companies c ON c.id = k.company_id
       ${clause}
       ORDER BY k.name, k.id ${page ? 'LIMIT @limit OFFSET @offset' : ''}`,
    )
    .all(page ? { ...params, ...page } : params) as ContactRow[];
  if (!page) return { contacts, total: contacts.length };
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM contacts k ${clause}`).get(params) as { total: number };
  return { contacts, total };
}

export function createContact(db: Database.Database, input: ContactInput): number {
  if (input.companyId !== null) getCompany(db, input.companyId);
  const info = db
    .prepare(
      'INSERT INTO contacts (name, email, phone, title, company_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(input.name, input.email, input.phone, input.title, input.companyId, input.createdAt ?? nowIso());
  return Number(info.lastInsertRowid);
}

export function updateContact(db: Database.Database, id: number, input: ContactInput): void {
  getContact(db, id);
  if (input.companyId !== null) getCompany(db, input.companyId);
  db.prepare('UPDATE contacts SET name = ?, email = ?, phone = ?, title = ?, company_id = ? WHERE id = ?').run(
    input.name,
    input.email,
    input.phone,
    input.title,
    input.companyId,
    id,
  );
}

/**
 * Delete a contact. Deals and the activities noted on them keep their
 * history — the FK is set to NULL (ON DELETE SET NULL) so nothing dangles
 * and the deal stays intact. An activity noted on this contact alone goes
 * with it: it would hang on nothing, which the table refuses, and a call
 * with somebody who is to be forgotten is not kept without them.
 */
export function deleteContact(db: Database.Database, id: number): void {
  getContact(db, id);
  db.transaction(() => {
    db.prepare('DELETE FROM activities WHERE contact_id = ? AND deal_id IS NULL').run(id);
    db.prepare('DELETE FROM contacts WHERE id = ?').run(id);
  })();
}
