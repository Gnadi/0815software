import type Database from 'better-sqlite3';
import type { FieldError, Withdrawal } from '../shared/types.js';
import { DomainError, nowIso } from './store.js';

/**
 * The electronic withdrawal function (§ 356a BGB, in force since 19 June
 * 2026): a consumer declares their withdrawal on the shop's own pages and gets
 * a receipt with its content, date and time.
 *
 * A declaration is always taken and never judged here — whether it was in
 * time, or concerns an order this shop knows, is for a person. The answer says
 * nothing about whether the order exists: the reference alone is guessable.
 */
export function recordWithdrawal(db: Database.Database, input: Record<string, unknown>, at = nowIso()): Withdrawal {
  const errors: FieldError[] = [];
  const line = (field: 'name' | 'email' | 'order_ref', max: number): string => {
    const value = typeof input[field] === 'string' ? (input[field] as string).trim() : '';
    if (value === '' || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
      errors.push({ field, message: `${field} is required (one line, max ${max} characters)` });
    }
    return value;
  };
  const name = line('name', 160);
  const email = line('email', 160);
  if (email !== '' && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(email)) errors.push({ field: 'email', message: 'email must look like an email address' });
  const orderRef = line('order_ref', 60);
  const scope = typeof input.scope === 'string' ? input.scope.trim() : '';
  if (scope.length > 1000) errors.push({ field: 'scope', message: 'scope must be at most 1000 characters' });
  if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);

  const order = db.prepare('SELECT id FROM orders WHERE ref = ? COLLATE NOCASE AND email = ? COLLATE NOCASE').get(orderRef, email) as { id: number } | undefined;
  const { lastInsertRowid } = db
    .prepare('INSERT INTO withdrawals (order_id, order_ref, name, email, scope, received_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(order?.id ?? null, orderRef, name, email, scope, at);
  return withdrawal(db, Number(lastInsertRowid));
}

const SELECT = `SELECT w.*, o.ref AS matched_ref FROM withdrawals w LEFT JOIN orders o ON o.id = w.order_id`;

export function withdrawal(db: Database.Database, id: number): Withdrawal {
  const row = db.prepare(`${SELECT} WHERE w.id = ?`).get(id) as Withdrawal | undefined;
  if (!row) throw new DomainError(404, 'Withdrawal not found');
  return row;
}

/** Open ones first, oldest first — each has a deadline (the money back within 14 days). */
export function withdrawalsPage(db: Database.Database, page: { limit: number; offset: number }): { withdrawals: Withdrawal[]; total: number } {
  const { total } = db.prepare('SELECT COUNT(*) AS total FROM withdrawals').get() as { total: number };
  const withdrawals = db
    .prepare(`${SELECT} ORDER BY w.handled_at IS NOT NULL, CASE WHEN w.handled_at IS NULL THEN w.id ELSE -w.id END LIMIT ? OFFSET ?`)
    .all(page.limit, page.offset) as Withdrawal[];
  return { withdrawals, total };
}

export function withdrawalsOf(db: Database.Database, orderId: number): Withdrawal[] {
  return db.prepare(`${SELECT} WHERE w.order_id = ? ORDER BY w.id`).all(orderId) as Withdrawal[];
}

export function handleWithdrawal(db: Database.Database, id: number, actor: string): Withdrawal {
  const row = withdrawal(db, id);
  if (row.handled_at) throw new DomainError(409, `Withdrawal was handled by ${row.handled_by} already`);
  db.prepare('UPDATE withdrawals SET handled_at = ?, handled_by = ? WHERE id = ?').run(nowIso(), actor, id);
  return withdrawal(db, id);
}
