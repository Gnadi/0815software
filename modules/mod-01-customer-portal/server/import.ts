import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { hashPassword, openLedger } from './auth.js';
import { isOrderStatus, type OrderStatus } from '../shared/types.js';

/**
 * How customers, orders and documents get into the portal: from a file the
 * operator's ERP exports, or one customer at a time (server/manage.ts is the
 * command around it).
 *
 * - **The whole file or nothing.** It is checked completely first and every
 *   mistake is named; then everything is written in one transaction.
 * - **The same file again changes nothing**, so it can run every night. A
 *   customer is known by the email, an order by its number, an event by status
 *   and time, a document by its customer and file name.
 * - **Nobody else's data.** An order number that belongs to another customer,
 *   and a document for another customer's order, are mistakes — never a move.
 * - **History is only added to.** Events are never changed or removed; the
 *   order's status is that of its latest one. What the ERP says about the
 *   items replaces what was here, and the total is computed from them.
 * - **An import sets no password.** A new customer cannot sign in until
 *   `reset-password` has issued one.
 */

/** In place of a hash: no password matches it. */
export const NO_PASSWORD = 'none';

export const DOC_TYPES = ['invoice', 'delivery_note', 'statement'] as const;
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

export class ImportError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join('\n'));
    this.problems = problems;
  }
}

interface CustomerIn {
  email: string;
  name: string;
  company: string;
}
interface OrderIn {
  order_no: string;
  customer: string;
  currency: string;
  items: { sku: string; description: string; quantity: number; unit_price_cents: number }[];
  events: { status: OrderStatus; at: string; note: string | null }[];
}
interface DocumentIn {
  customer: string;
  order_no: string | null;
  doc_type: string;
  title: string;
  filename: string;
  created_at: string;
  path: string;
}
interface Checked {
  customers: CustomerIn[];
  orders: OrderIn[];
  documents: DocumentIn[];
}

export interface ImportReport {
  customers: { added: string[]; changed: string[] };
  orders: { added: number; changed: number; events: number };
  documents: { added: number; changed: number };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function normalizeEmail(raw: unknown): string | null {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return /^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : null;
}

/** ISO 8601 with a time zone, or a bare date — kept as UTC, which is what the portal sorts by. */
function instant(raw: unknown): string | null {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/.test(raw)) return null;
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) return null;
  // 2026-02-30 is not refused by Date, it becomes March.
  const day = new Date(`${raw.slice(0, 10)}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(raw.slice(0, 10)) ? at.toISOString() : null;
}

/** Check the whole file. `baseDir` is where the documents' `file` paths start. */
function check(raw: unknown, baseDir: string): Checked {
  const problems: string[] = [];
  if (!isObject(raw)) throw new ImportError(['the file must hold one object with customers, orders and documents']);
  for (const key of Object.keys(raw)) if (!['customers', 'orders', 'documents'].includes(key)) problems.push(`unknown section "${key}"`);

  const rows = (key: string): Record<string, unknown>[] => {
    const list = raw[key] ?? [];
    if (!Array.isArray(list)) {
      problems.push(`${key} must be a list`);
      return [];
    }
    return list.map((row, i) => {
      if (isObject(row)) return row;
      problems.push(`${key}[${i}] must be an object`);
      return {};
    });
  };
  const text = (row: Record<string, unknown>, field: string, at: string, max = 200): string => {
    const v = row[field];
    if (typeof v === 'string' && v.trim() !== '' && v.length <= max) return v.trim();
    problems.push(`${at}.${field} must be a text of 1 to ${max} characters`);
    return '';
  };
  const email = (row: Record<string, unknown>, field: string, at: string): string => {
    const v = normalizeEmail(row[field]);
    if (v === null) problems.push(`${at}.${field} must be an email address`);
    return v ?? '';
  };
  const date = (row: Record<string, unknown>, field: string, at: string): string => {
    const v = instant(row[field]);
    if (v === null) problems.push(`${at}.${field} must be a date (2026-03-01) or a time with its zone (2026-03-01T09:30:00Z)`);
    return v ?? '';
  };
  const once = (what: string): ((key: string, at: string) => void) => {
    const seen = new Set<string>();
    return (key, at) => {
      if (key !== '' && seen.has(key)) problems.push(`${at}: ${what} ${key} is in the file twice`);
      seen.add(key);
    };
  };

  const oneCustomer = once('customer');
  const customers = rows('customers').map((row, i): CustomerIn => {
    const at = `customers[${i}]`;
    const out = { email: email(row, 'email', at), name: text(row, 'name', at), company: text(row, 'company', at) };
    oneCustomer(out.email, at);
    return out;
  });

  const oneOrder = once('order');
  const orders = rows('orders').map((row, i): OrderIn => {
    const at = `orders[${i}]`;
    const currency = row.currency ?? 'EUR';
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) problems.push(`${at}.currency must be a code like EUR`);
    const list = (key: string): Record<string, unknown>[] => {
      const v = row[key];
      if (Array.isArray(v) && v.length > 0 && v.every(isObject)) return v;
      problems.push(`${at}.${key} must be a list with at least one entry`);
      return [];
    };
    const items = list('items').map((item, j) => {
      const here = `${at}.items[${j}]`;
      const { quantity, unit_price_cents } = item;
      if (!Number.isInteger(quantity) || (quantity as number) < 1) problems.push(`${here}.quantity must be a whole number of at least 1`);
      if (!Number.isInteger(unit_price_cents)) problems.push(`${here}.unit_price_cents must be a whole number of cents`);
      return { sku: text(item, 'sku', here), description: text(item, 'description', here, 500), quantity: quantity as number, unit_price_cents: unit_price_cents as number };
    });
    const events = list('events').map((event, j) => {
      const here = `${at}.events[${j}]`;
      const status = typeof event.status === 'string' ? event.status : '';
      if (!isOrderStatus(status)) problems.push(`${here}.status must be placed, confirmed, shipped, delivered or cancelled`);
      return { status: status as OrderStatus, at: date(event, 'at', here), note: event.note === undefined || event.note === null ? null : text(event, 'note', here, 500) };
    });
    const out = { order_no: text(row, 'order_no', at, 80), customer: email(row, 'customer', at), currency: currency as string, items, events };
    oneOrder(out.order_no, at);
    return out;
  });

  const oneDocument = once('document');
  const documents = rows('documents').map((row, i): DocumentIn => {
    const at = `documents[${i}]`;
    const docType = row.doc_type;
    if (!(DOC_TYPES as readonly unknown[]).includes(docType)) problems.push(`${at}.doc_type must be ${DOC_TYPES.join(', ')}`);
    const file = text(row, 'file', at, 500);
    const path = resolve(baseDir, file);
    if (file !== '') {
      if (!existsSync(path) || !statSync(path).isFile()) problems.push(`${at}.file: ${path} is not there`);
      else if (statSync(path).size > MAX_DOCUMENT_BYTES) problems.push(`${at}.file: ${path} is larger than 50 MB`);
    }
    const out = {
      customer: email(row, 'customer', at),
      order_no: row.order_no === undefined || row.order_no === null ? null : text(row, 'order_no', at, 80),
      doc_type: docType as string,
      title: text(row, 'title', at),
      filename: basename(file),
      created_at: date(row, 'created_at', at),
      path,
    };
    oneDocument(`${out.filename} of ${out.customer}`, at);
    return out;
  });

  if (problems.length > 0) throw new ImportError(problems);
  return { customers, orders, documents };
}

export function importData(db: Database.Database, documentsDir: string, raw: unknown, baseDir: string, now = new Date()): ImportReport {
  const data = check(raw, baseDir);
  const report: ImportReport = { customers: { added: [], changed: [] }, orders: { added: 0, changed: 0, events: 0 }, documents: { added: 0, changed: 0 } };
  const problems: string[] = [];
  const written: string[] = [];
  const replaced: string[] = [];
  mkdirSync(documentsDir, { recursive: true });

  const customerId = (email: string, at: string): number | null => {
    const row = db.prepare('SELECT id FROM customers WHERE email = ?').get(email) as { id: number } | undefined;
    if (!row) problems.push(`${at}: there is no customer ${email} — neither in the portal nor in this file`);
    return row?.id ?? null;
  };

  const write = db.transaction(() => {
    for (const c of data.customers) {
      const known = db.prepare('SELECT id, name, company FROM customers WHERE email = ?').get(c.email) as { id: number; name: string; company: string } | undefined;
      if (!known) {
        db.prepare('INSERT INTO customers (email, name, company, password_hash, created_at) VALUES (?, ?, ?, ?, ?)').run(c.email, c.name, c.company, NO_PASSWORD, now.toISOString());
        report.customers.added.push(c.email);
      } else if (known.name !== c.name || known.company !== c.company) {
        db.prepare('UPDATE customers SET name = ?, company = ? WHERE id = ?').run(c.name, c.company, known.id);
        report.customers.changed.push(c.email);
      }
    }

    data.orders.forEach((o, i) => {
      const owner = customerId(o.customer, `orders[${i}]`);
      if (owner === null) return;
      const total = o.items.reduce((sum, item) => sum + item.quantity * item.unit_price_cents, 0);
      const known = db.prepare('SELECT id, customer_id FROM orders WHERE order_no = ?').get(o.order_no) as { id: number; customer_id: number } | undefined;
      if (known && known.customer_id !== owner) {
        problems.push(`orders[${i}]: ${o.order_no} belongs to another customer`);
        return;
      }
      const id =
        known?.id ??
        Number(
          db
            .prepare('INSERT INTO orders (customer_id, order_no, status, currency, total_cents, placed_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(owner, o.order_no, o.events[0]!.status, o.currency, total, o.events[0]!.at).lastInsertRowid,
        );
      const had = db.prepare('SELECT sku, description, quantity, unit_price_cents FROM order_items WHERE order_id = ? ORDER BY id').all(id);
      const otherItems = JSON.stringify(had) !== JSON.stringify(o.items);
      if (otherItems) {
        db.prepare('DELETE FROM order_items WHERE order_id = ?').run(id);
        const add = db.prepare('INSERT INTO order_items (order_id, sku, description, quantity, unit_price_cents) VALUES (?, ?, ?, ?, ?)');
        for (const item of o.items) add.run(id, item.sku, item.description, item.quantity, item.unit_price_cents);
      }
      let events = 0;
      for (const e of o.events) {
        if (db.prepare('SELECT 1 FROM order_events WHERE order_id = ? AND status = ? AND at = ?').get(id, e.status, e.at)) continue;
        db.prepare('INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)').run(id, e.status, e.at, e.note);
        events += 1;
      }
      const timeline = db.prepare('SELECT status, at FROM order_events WHERE order_id = ? ORDER BY at, id').all(id) as { status: string; at: string }[];
      const updated = db
        .prepare('UPDATE orders SET status = @status, currency = @currency, total_cents = @total, placed_at = @placed WHERE id = @id AND (status, currency, total_cents, placed_at) IS NOT (@status, @currency, @total, @placed)')
        .run({ id, status: timeline[timeline.length - 1]!.status, currency: o.currency, total, placed: timeline[0]!.at }).changes;
      if (!known) report.orders.added += 1;
      else if (otherItems || events > 0 || updated > 0) report.orders.changed += 1;
      report.orders.events += events;
    });

    data.documents.forEach((d, i) => {
      const owner = customerId(d.customer, `documents[${i}]`);
      if (owner === null) return;
      let orderId: number | null = null;
      if (d.order_no !== null) {
        const order = db.prepare('SELECT id FROM orders WHERE order_no = ? AND customer_id = ?').get(d.order_no, owner) as { id: number } | undefined;
        if (!order) {
          problems.push(`documents[${i}]: ${d.customer} has no order ${d.order_no}`);
          return;
        }
        orderId = order.id;
      }
      // Nothing is copied for a file that is going to be refused.
      if (problems.length > 0) return;
      const content = readFileSync(d.path);
      const known = db.prepare('SELECT * FROM documents WHERE customer_id = ? AND filename = ?').get(owner, d.filename) as
        | { id: number; order_id: number | null; doc_type: string; title: string; created_at: string; stored_name: string }
        | undefined;
      if (known) {
        const stored = resolve(documentsDir, known.stored_name);
        const same = existsSync(stored) && readFileSync(stored).equals(content);
        if (same && known.order_id === orderId && known.doc_type === d.doc_type && known.title === d.title && known.created_at === d.created_at) return;
        if (!same) replaced.push(stored);
      }
      // Not the file's own name: that one may be longer than a disk takes.
      const storedName = `c${owner}-${randomBytes(12).toString('hex')}${extname(d.filename).slice(0, 12)}`;
      const target = resolve(documentsDir, storedName);
      const keepFile = known !== undefined && !replaced.includes(resolve(documentsDir, known.stored_name));
      if (!keepFile) {
        writeFileSync(target, content, { flag: 'wx' });
        written.push(target);
      }
      if (known) {
        db.prepare('UPDATE documents SET order_id = ?, doc_type = ?, title = ?, stored_name = ?, size_bytes = ?, created_at = ? WHERE id = ?').run(
          orderId, d.doc_type, d.title, keepFile ? known.stored_name : storedName, content.length, d.created_at, known.id,
        );
        report.documents.changed += 1;
      } else {
        db.prepare('INSERT INTO documents (customer_id, order_id, doc_type, title, filename, stored_name, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          owner, orderId, d.doc_type, d.title, d.filename, storedName, content.length, d.created_at,
        );
        report.documents.added += 1;
      }
    });

    if (problems.length > 0) throw new ImportError(problems);
  });

  try {
    write();
  } catch (err) {
    // Nothing was committed, so nothing refers to the copies.
    for (const file of written) rmSync(file, { force: true });
    throw err;
  }
  // Only now: until the commit the database still named them.
  for (const file of replaced) rmSync(file, { force: true });
  return report;
}

/**
 * Issue a new password and end every session. Returned once and stored only as
 * a hash; the customer changes it under Account.
 */
export async function resetPassword(db: Database.Database, email: string): Promise<{ customerId: number; password: string }> {
  const customer = db.prepare('SELECT id FROM customers WHERE email = ?').get(email) as { id: number } | undefined;
  if (!customer) throw new ImportError([`there is no customer ${email}`]);
  const password = randomBytes(12).toString('base64url');
  const hash = await hashPassword(password);
  db.prepare('UPDATE customers SET password_hash = ?, token_version = token_version + 1 WHERE id = ?').run(hash, customer.id);
  openLedger(db).revokeSubject(String(customer.id));
  return { customerId: customer.id, password };
}
