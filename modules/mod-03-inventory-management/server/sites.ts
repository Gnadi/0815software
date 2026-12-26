import type Database from 'better-sqlite3';
import type { FieldError, Supplier, Warehouse } from '../shared/types.js';
import { DomainError } from './ledger.js';

/**
 * Warehouses and suppliers — the master data everything else points at. An
 * empty installation starts here: without a warehouse there is nowhere to
 * receive anything.
 *
 * Neither is ever deleted: ledger movements and purchase orders refer to them.
 * A warehouse code is what other modules name it by (goods issues, goods
 * receipts, reservations), so it is fixed once anything was booked there.
 */

const CODE = /^[A-Z0-9][A-Z0-9-]{0,19}$/;

function text(value: unknown, field: string, max: number, errors: FieldError[]): string {
  const v = typeof value === 'string' ? value.trim() : '';
  if (v === '' || v.length > max) errors.push({ field, message: `${field} is required (max ${max} characters)` });
  return v;
}

function check(errors: FieldError[]): void {
  if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);
}

export function saveWarehouse(db: Database.Database, id: number | null, input: Record<string, unknown>): Warehouse {
  const errors: FieldError[] = [];
  const code = text(input.code, 'code', 20, errors).toUpperCase();
  const name = text(input.name, 'name', 120, errors);
  if (errors.length === 0 && !CODE.test(code)) errors.push({ field: 'code', message: 'Code: letters, digits and dashes only' });
  check(errors);
  return db.transaction(() => {
    if (db.prepare('SELECT 1 FROM warehouses WHERE code = ? AND id IS NOT ?').get(code, id)) check([{ field: 'code', message: `Warehouse ${code} already exists` }]);
    if (id === null) {
      id = Number(db.prepare('INSERT INTO warehouses (code, name) VALUES (?, ?)').run(code, name).lastInsertRowid);
    } else {
      const existing = db.prepare('SELECT * FROM warehouses WHERE id = ?').get(id) as Warehouse | undefined;
      if (!existing) throw new DomainError(404, 'Warehouse not found');
      if (existing.code !== code && db.prepare('SELECT 1 FROM movements WHERE warehouse_id = ? LIMIT 1').get(id)) {
        throw new DomainError(409, `${existing.code} has stock movements, so its code is fixed — other modules name it by this code. The name can change.`);
      }
      db.prepare('UPDATE warehouses SET code = ?, name = ? WHERE id = ?').run(code, name, id);
    }
    return db.prepare('SELECT * FROM warehouses WHERE id = ?').get(id) as Warehouse;
  })();
}

export function saveSupplier(db: Database.Database, id: number | null, input: Record<string, unknown>): Supplier {
  const errors: FieldError[] = [];
  const name = text(input.name, 'name', 200, errors);
  const email = typeof input.email === 'string' && input.email.trim() !== '' ? input.email.trim() : null;
  if (email !== null && (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email))) errors.push({ field: 'email', message: 'Not an email address' });
  check(errors);
  if (id === null) {
    id = Number(db.prepare('INSERT INTO suppliers (name, email) VALUES (?, ?)').run(name, email).lastInsertRowid);
  } else if (db.prepare('UPDATE suppliers SET name = ?, email = ? WHERE id = ?').run(name, email, id).changes === 0) {
    throw new DomainError(404, 'Supplier not found');
  }
  return db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id) as Supplier;
}
