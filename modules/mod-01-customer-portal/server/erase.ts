import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { ImportError } from './import.js';

/**
 * Remove a customer whole (GDPR Art. 17): account, orders, timeline, documents
 * and their files. Nothing here has to be kept — the portal shows copies, and
 * the voucher the law wants is in the system they were imported from.
 */
export function eraseCustomer(db: Database.Database, documentsDir: string, email: string): { customerId: number; orders: number; documents: number } {
  const customer = db.prepare('SELECT id FROM customers WHERE email = ?').get(email) as { id: number } | undefined;
  if (!customer) throw new ImportError([`${email} is not a customer`]);
  const files = (db.prepare('SELECT stored_name FROM documents WHERE customer_id = ?').all(customer.id) as { stored_name: string }[]).map((d) => resolve(documentsDir, d.stored_name));
  const orders = db.transaction(() => {
    db.prepare('DELETE FROM documents WHERE customer_id = ?').run(customer.id);
    db.prepare('DELETE FROM order_events WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ?)').run(customer.id);
    db.prepare('DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ?)').run(customer.id);
    const { changes } = db.prepare('DELETE FROM orders WHERE customer_id = ?').run(customer.id);
    db.prepare('DELETE FROM customers WHERE id = ?').run(customer.id);
    return changes;
  })();
  // Rows first: a file without a row can be reached by nobody, a row without its file answers with an error.
  for (const path of files) rmSync(path, { force: true });
  return { customerId: customer.id, orders, documents: files.length };
}
