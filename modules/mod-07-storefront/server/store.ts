import { businessDate } from './business-date.js';
import { isCalendarDay } from './request-errors.js';
import type Database from 'better-sqlite3';
import { msg } from '../shared/i18n.js';
import { computeTotals, fmtEur, lineGrossCents, shippingCents } from '../shared/money.js';
import {
  NEXT_STATUS,
  type Cart,
  type Buyer,
  type CartLine,
  type Category,
  type FieldError,
  type GuestOrder,
  type OrderDetail,
  type OrderEvent,
  type OrderLine,
  type OrderRefund,
  type OrderRow,
  type OrderStatus,
  type PaymentStatus,
  type Product,
  type ShopProduct,
  type ShortageItem,
} from '../shared/types.js';
import { currentSettings } from './shop-settings.js';
import { withdrawalsOf } from './withdrawals.js';

/** A LIKE pattern that matches the term literally — see the ESCAPE clauses below. */
export function likeTerm(term: string): string {
  return `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

/** Error with an HTTP status, optional per-field details, and optional shortage items. */
export class DomainError extends Error {
  status: number;
  details: FieldError[];
  items?: ShortageItem[];

  constructor(status: number, message: string, details: FieldError[] = [], items?: ShortageItem[]) {
    super(message);
    this.status = status;
    this.details = details;
    this.items = items;
  }
}

export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function requireRow<T>(row: T | undefined, what: string): T {
  if (row === undefined) throw new DomainError(404, `${what} not found`);
  return row;
}

// ── Catalogue ──────────────────────────────────────────────────────────

export function getCategory(db: Database.Database, id: number): Category {
  return requireRow(
    db.prepare('SELECT * FROM categories WHERE id = ?').get(id) as Category | undefined,
    'Category',
  );
}

export function getProduct(db: Database.Database, id: number): Product {
  return requireRow(
    db.prepare('SELECT * FROM products WHERE id = ?').get(id) as Product | undefined,
    'Product',
  );
}

export interface ShopListOptions {
  categoryId?: number;
  search?: string;
}

/** Products as the public shop sees them: never archived, joined category. */
export function shopProducts(db: Database.Database, opts: ShopListOptions = {}): ShopProduct[] {
  const clauses = ['p.archived = 0'];
  const params: (string | number)[] = [];
  if (opts.categoryId !== undefined) {
    clauses.push('p.category_id = ?');
    params.push(opts.categoryId);
  }
  const search = opts.search?.trim();
  if (search) {
    clauses.push('(p.name LIKE ? ESCAPE \'\\\' OR p.description LIKE ? ESCAPE \'\\\' OR p.sku LIKE ? ESCAPE \'\\\')');
    const like = likeTerm(search);
    params.push(like, like, like);
  }
  return db
    .prepare(
      `SELECT p.id, p.sku, p.name, p.description, p.unit_price_cents, p.vat_rate,
              p.stock, p.category_id, p.accent, p.created_at, c.name AS category_name
       FROM products p JOIN categories c ON c.id = p.category_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY c.position, c.name, p.name`,
    )
    .all(...params) as ShopProduct[];
}

export function shopProduct(db: Database.Database, id: number): ShopProduct {
  return requireRow(
    db
      .prepare(
        `SELECT p.id, p.sku, p.name, p.description, p.unit_price_cents, p.vat_rate,
                p.stock, p.category_id, p.accent, p.created_at, c.name AS category_name
         FROM products p JOIN categories c ON c.id = p.category_id
         WHERE p.id = ? AND p.archived = 0`,
      )
      .get(id) as ShopProduct | undefined,
    'Product',
  );
}

// ── Cart ───────────────────────────────────────────────────────────────

export function createCart(db: Database.Database): number {
  const now = nowIso();
  const info = db.prepare('INSERT INTO carts (created_at, updated_at) VALUES (?, ?)').run(now, now);
  return Number(info.lastInsertRowid);
}

export function cartExists(db: Database.Database, cartId: number): boolean {
  return db.prepare('SELECT 1 FROM carts WHERE id = ?').get(cartId) !== undefined;
}

interface CartLineRow {
  product_id: number;
  quantity: number;
  sku: string;
  name: string;
  unit_price_cents: number;
  vat_rate: number;
  accent: string | null;
  stock: number;
  archived: 0 | 1;
}

function cartLineRows(db: Database.Database, cartId: number): CartLineRow[] {
  return db
    .prepare(
      `SELECT l.product_id, l.quantity, p.sku, p.name, p.unit_price_cents,
              p.vat_rate, p.accent, p.stock, p.archived
       FROM cart_lines l JOIN products p ON p.id = l.product_id
       WHERE l.cart_id = ? ORDER BY l.id`,
    )
    .all(cartId) as CartLineRow[];
}

/** The cart against the LIVE catalogue — prices and availability are current, never cached. */
export function cartDetail(db: Database.Database, cartId: number | null): Cart {
  const rows = cartId === null ? [] : cartLineRows(db, cartId);
  const lines: CartLine[] = rows.map((row) => ({
    product_id: row.product_id,
    sku: row.sku,
    name: row.name,
    quantity: row.quantity,
    unit_price_cents: row.unit_price_cents,
    vat_rate: row.vat_rate,
    accent: row.accent,
    available: row.archived ? 0 : row.stock,
    line_gross_cents: lineGrossCents(row),
  }));
  return {
    lines,
    totals: computeTotals(lines, shippingCents(currentSettings(db).settings, lines)),
    item_count: lines.reduce((sum, l) => sum + l.quantity, 0),
  };
}

function assertAvailable(product: Product, requested: number): void {
  const available = product.archived ? 0 : product.stock;
  if (requested > available) {
    throw new DomainError(
      422,
      `Only ${available} × ${product.name} available`,
      [{ field: 'quantity', message: `Only ${available} available (requested ${requested})` }],
      [
        {
          product_id: product.id,
          sku: product.sku,
          name: product.name,
          requested,
          available,
        },
      ],
    );
  }
}

/** Add quantity to a cart line (creating it), validating against live stock. */
export function addCartItem(
  db: Database.Database,
  cartId: number,
  productId: number,
  quantity: number,
): void {
  const product = getProduct(db, productId);
  if (product.archived) throw new DomainError(404, 'Product not found');
  db.transaction(() => {
    const existing = db
      .prepare('SELECT quantity FROM cart_lines WHERE cart_id = ? AND product_id = ?')
      .get(cartId, productId) as { quantity: number } | undefined;
    const total = (existing?.quantity ?? 0) + quantity;
    assertAvailable(product, total);
    db.prepare(
      `INSERT INTO cart_lines (cart_id, product_id, quantity) VALUES (?, ?, ?)
       ON CONFLICT (cart_id, product_id) DO UPDATE SET quantity = ?`,
    ).run(cartId, productId, total, total);
    db.prepare('UPDATE carts SET updated_at = ? WHERE id = ?').run(nowIso(), cartId);
  })();
}

/** Set a cart line's quantity exactly (0 removes it), validating against live stock. */
export function setCartItem(
  db: Database.Database,
  cartId: number,
  productId: number,
  quantity: number,
): void {
  if (quantity === 0) {
    removeCartItem(db, cartId, productId);
    return;
  }
  const product = getProduct(db, productId);
  if (product.archived) throw new DomainError(404, 'Product not found');
  assertAvailable(product, quantity);
  const info = db
    .prepare('UPDATE cart_lines SET quantity = ? WHERE cart_id = ? AND product_id = ?')
    .run(quantity, cartId, productId);
  if (info.changes === 0) throw new DomainError(404, 'Cart line not found');
  db.prepare('UPDATE carts SET updated_at = ? WHERE id = ?').run(nowIso(), cartId);
}

export function removeCartItem(db: Database.Database, cartId: number, productId: number): void {
  const info = db
    .prepare('DELETE FROM cart_lines WHERE cart_id = ? AND product_id = ?')
    .run(cartId, productId);
  if (info.changes === 0) throw new DomainError(404, 'Cart line not found');
  db.prepare('UPDATE carts SET updated_at = ? WHERE id = ?').run(nowIso(), cartId);
}

// ── Checkout ───────────────────────────────────────────────────────────

export interface CheckoutInput {
  customerName: string;
  email: string;
  address: string;
  /** Who they say they are. The shop asks everyone; the demo data does not. */
  buyer?: Buyer;
  company?: string | null;
  vatId?: string | null;
  /** The total the buyer was shown when they ordered; a different one is refused (409). */
  expectedGrossCents?: number;
  placedAt?: string;
}

/**
 * Checkout — the transaction the whole module exists for. In ONE SQLite
 * transaction (better-sqlite3 serializes writes, so it is atomic and
 * isolated):
 *
 *   1. every cart line is re-validated against CURRENT stock — if ANY
 *      line cannot be fulfilled the whole transaction throws a 422
 *      listing every offending item, and no stock has been touched;
 *   2. stock is decremented per line;
 *   3. the order ref is drawn from the gapless per-year counter;
 *   4. sku, name, unit price and VAT rate are SNAPSHOTTED into
 *      order_lines — later catalogue edits never alter this order;
 *   5. the 'placed' event is appended and the cart is deleted.
 */
export function checkout(
  db: Database.Database,
  cartId: number,
  input: CheckoutInput,
): { orderId: number; ref: string } {
  return db.transaction(() => {
    const rows = cartLineRows(db, cartId);
    if (rows.length === 0) {
      throw new DomainError(422, 'Validation failed', [
        { field: 'cart', message: 'The cart is empty' },
      ]);
    }

    const shortages: ShortageItem[] = rows
      .filter((row) => row.quantity > (row.archived ? 0 : row.stock))
      .map((row) => ({
        product_id: row.product_id,
        sku: row.sku,
        name: row.name,
        requested: row.quantity,
        available: row.archived ? 0 : row.stock,
      }));
    if (shortages.length > 0) {
      throw new DomainError(
        422,
        'Insufficient stock',
        shortages.map((s) => ({
          field: s.sku,
          message: `Only ${s.available} × ${s.name} available (requested ${s.requested})`,
        })),
        shortages,
      );
    }

    // Prices are live until this moment: what the buyer agreed to pay is what
    // they were shown, or they are asked again.
    const shipping = shippingCents(currentSettings(db).settings, rows);
    const { gross_cents } = computeTotals(rows, shipping);
    if (input.expectedGrossCents !== undefined && input.expectedGrossCents !== gross_cents) {
      throw new DomainError(409, `Prices changed while you were ordering — the total is now ${fmtEur(gross_cents)}. Please check your order again.`);
    }

    const decrement = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?');
    for (const row of rows) decrement.run(row.quantity, row.product_id);

    const placedAt = input.placedAt ?? nowIso();
    const year = Number(businessDate(new Date(placedAt)).slice(0, 4));
    const counter = db
      .prepare(
        `INSERT INTO order_counters (year, last_seq) VALUES (?, 1)
         ON CONFLICT (year) DO UPDATE SET last_seq = last_seq + 1
         RETURNING last_seq`,
      )
      .get(year) as { last_seq: number };
    const ref = `ORD-${year}-${String(counter.last_seq).padStart(4, '0')}`;

    const info = db
      .prepare(
        `INSERT INTO orders (ref, status, customer_name, email, address, created_at, buyer, company, vat_id, shipping_cents, settings_id)
         VALUES (?, 'placed', ?, ?, ?, ?, ?, ?, ?, ?, (SELECT MAX(id) FROM shop_settings))`,
      )
      .run(ref, input.customerName, input.email, input.address, placedAt, input.buyer ?? null, input.company ?? null, input.vatId ?? null, shipping);
    const orderId = Number(info.lastInsertRowid);

    const insertLine = db.prepare(
      `INSERT INTO order_lines (order_id, position, product_id, sku, name, quantity, unit_price_cents, vat_rate)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    rows.forEach((row, i) => {
      insertLine.run(orderId, i + 1, row.product_id, row.sku, row.name, row.quantity, row.unit_price_cents, row.vat_rate);
    });

    // The guest placed it; the shop keeps no account to name them by.
    appendEvent(db, orderId, 'placed', placedAt, null, 'customer');
    db.prepare('DELETE FROM carts WHERE id = ?').run(cartId);
    return { orderId, ref };
  })();
}

// ── Orders ─────────────────────────────────────────────────────────────

interface OrderStoredRow {
  id: number;
  ref: string;
  status: OrderStatus;
  customer_name: string;
  buyer: Buyer | null;
  company: string | null;
  vat_id: string | null;
  email: string;
  address: string;
  paid_at: string | null;
  paid_by: string | null;
  payment_ref: string | null;
  cancelled_at: string | null;
  created_at: string;
  shipping_cents: number;
  /** What ended the latest payment, if anything did. */
  last_refund: 'refund' | 'correction' | null;
  /** Given back of the payment that stands. */
  refunded_cents: number;
}

const ENDED = "kind IN ('refund', 'correction')";
const LAST_REFUND = `(SELECT kind FROM order_refunds r WHERE r.order_id = orders.id AND r.${ENDED} ORDER BY r.id DESC LIMIT 1)`;
// Since the last payment was ended: an order can be paid, refunded and paid again.
const REFUNDED = `(SELECT COALESCE(SUM(CASE r.kind WHEN 'partial' THEN r.amount_cents ELSE -r.amount_cents END), 0) FROM order_refunds r
  WHERE r.order_id = orders.id AND r.kind IN ('partial', 'returned')
    AND r.id > COALESCE((SELECT MAX(e.id) FROM order_refunds e WHERE e.order_id = orders.id AND e.${ENDED}), 0))`;
const ORDER_SELECT = `SELECT orders.*, ${LAST_REFUND} AS last_refund, ${REFUNDED} AS refunded_cents FROM orders`;

function getOrder(db: Database.Database, id: number): OrderStoredRow {
  return requireRow(
    db.prepare(`${ORDER_SELECT} WHERE id = ?`).get(id) as OrderStoredRow | undefined,
    'Order',
  );
}

function orderLines(db: Database.Database, orderId: number): OrderLine[] {
  const rows = db
    .prepare('SELECT * FROM order_lines WHERE order_id = ? ORDER BY position, id')
    .all(orderId) as Omit<OrderLine, 'line_gross_cents'>[];
  return rows.map((row) => ({ ...row, line_gross_cents: lineGrossCents(row) }));
}

function orderEvents(db: Database.Database, orderId: number): OrderEvent[] {
  return db
    .prepare('SELECT * FROM order_events WHERE order_id = ? ORDER BY at, id')
    .all(orderId) as OrderEvent[];
}

function appendEvent(
  db: Database.Database,
  orderId: number,
  status: OrderStatus,
  at: string,
  note: string | null,
  actor: string,
): void {
  db.prepare('INSERT INTO order_events (order_id, status, at, note, actor) VALUES (?, ?, ?, ?, ?)').run(
    orderId,
    status,
    at,
    note,
    actor,
  );
}

function paymentStatusOf(order: OrderStoredRow): PaymentStatus {
  if (order.paid_at) return 'paid';
  return order.last_refund === 'refund' ? 'refunded' : 'unpaid';
}

function toRow(db: Database.Database, order: OrderStoredRow): { row: OrderRow; lines: OrderLine[] } {
  const lines = orderLines(db, order.id);
  return { lines, row: rowOf(order, lines) };
}

function rowOf(order: OrderStoredRow, lines: OrderLine[]): OrderRow {
  const totals = computeTotals(lines, order.shipping_cents);
  return {
    id: order.id,
    ref: order.ref,
    status: order.status,
    payment_status: paymentStatusOf(order),
    customer_name: order.customer_name,
    buyer: order.buyer,
    company: order.company,
    vat_id: order.vat_id,
    email: order.email,
    item_count: lines.reduce((sum, l) => sum + l.quantity, 0),
    net_cents: totals.net_cents,
    vat_cents: totals.vat_cents,
    gross_cents: totals.gross_cents,
    shipping_cents: order.shipping_cents,
    refunded_cents: order.refunded_cents,
    created_at: order.created_at,
  };
}

export interface OrderListOptions {
  status?: OrderStatus;
  payment?: PaymentStatus;
  search?: string;
}

/**
 * Order rows with their derived totals. The lines of all of them are loaded
 * in grouped batches — one query per 500 orders, not one per order — and the
 * batch stays far below SQLite's limit on bound parameters.
 */
function rowsOf(db: Database.Database, orders: OrderStoredRow[]): OrderRow[] {
  const linesBy = new Map<number, OrderLine[]>();
  for (let i = 0; i < orders.length; i += 500) {
    const ids = orders.slice(i, i + 500).map((o) => o.id);
    const rows = db
      .prepare(`SELECT * FROM order_lines WHERE order_id IN (${ids.map(() => '?').join(',')}) ORDER BY order_id, position, id`)
      .all(...ids) as Omit<OrderLine, 'line_gross_cents'>[];
    for (const row of rows) {
      const list = linesBy.get(row.order_id) ?? [];
      list.push({ ...row, line_gross_cents: lineGrossCents(row) });
      linesBy.set(row.order_id, list);
    }
  }
  return orders.map((order) => rowOf(order, linesBy.get(order.id) ?? []));
}

function orderWhere(opts: OrderListOptions): { where: string; params: (string | number)[] } {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (opts.status) {
    clauses.push('status = ?');
    params.push(opts.status);
  }
  if (opts.payment) {
    clauses.push(
      opts.payment === 'paid'
        ? 'paid_at IS NOT NULL'
        : `paid_at IS NULL AND ${LAST_REFUND} IS ${opts.payment === 'refunded' ? '' : 'NOT '}'refund'`,
    );
  }
  const search = opts.search?.trim();
  if (search) {
    clauses.push('(ref LIKE ? ESCAPE \'\\\' OR customer_name LIKE ? ESCAPE \'\\\' OR email LIKE ? ESCAPE \'\\\' OR company LIKE ? ESCAPE \'\\\')');
    const like = likeTerm(search);
    params.push(like, like, like, like);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/** Every matching order — for the CSV export and the shell summary. */
export function listOrders(db: Database.Database, opts: OrderListOptions = {}): OrderRow[] {
  const { where, params } = orderWhere(opts);
  const orders = db.prepare(`${ORDER_SELECT} ${where} ORDER BY ref DESC, id DESC`).all(...params) as OrderStoredRow[];
  return rowsOf(db, orders);
}

/** One page of the admin order list, newest reference first. */
export function listOrdersPage(
  db: Database.Database,
  opts: OrderListOptions,
  page: { limit: number; offset: number },
): { orders: OrderRow[]; total: number } {
  const { where, params } = orderWhere(opts);
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM orders ${where}`).get(...params) as { total: number };
  const orders = db
    .prepare(`${ORDER_SELECT} ${where} ORDER BY ref DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, page.limit, page.offset) as OrderStoredRow[];
  return { orders: rowsOf(db, orders), total };
}

export function orderDetail(db: Database.Database, id: number): OrderDetail {
  const order = getOrder(db, id);
  const { row, lines } = toRow(db, order);
  return {
    ...row,
    address: order.address,
    paid_at: order.paid_at,
    paid_by: order.paid_by,
    paid_online: order.payment_ref !== null,
    refunds: db
      .prepare('SELECT id, kind, refunded_on, amount_cents, reference, actor, at, paid_at, paid_by FROM order_refunds WHERE order_id = ? ORDER BY id')
      .all(id) as OrderRefund[],
    withdrawals: withdrawalsOf(db, id),
    cancelled_at: order.cancelled_at,
    lines,
    vat_breakdown: computeTotals(lines, order.shipping_cents).by_rate,
    events: orderEvents(db, order.id),
  };
}

/** The guest view behind the signed lookup link — no address, no admin ids. */
export function guestOrder(db: Database.Database, orderId: number): GuestOrder {
  const order = getOrder(db, orderId);
  const lines = orderLines(db, orderId);
  return {
    ref: order.ref,
    status: order.status,
    payment_status: paymentStatusOf(order),
    refunded_cents: order.refunded_cents,
    customer_name: order.customer_name,
    buyer: order.buyer,
    company: order.company,
    created_at: order.created_at,
    lines: lines.map(({ sku, name, quantity, unit_price_cents, vat_rate, line_gross_cents }) => ({
      sku,
      name,
      quantity,
      unit_price_cents,
      vat_rate,
      line_gross_cents,
    })),
    totals: computeTotals(lines, order.shipping_cents),
    events: orderEvents(db, orderId).map(({ status, at }) => ({ status, at })),
  };
}

/**
 * Move an order one step forward. Only the single next step is legal:
 * skipping ahead (delivered before shipped) or moving backwards is a
 * 422; touching a terminal order is a 409.
 */
export function transitionOrder(
  db: Database.Database,
  id: number,
  target: OrderStatus,
  actor: string,
  at?: string,
): void {
  const order = getOrder(db, id);
  const next = NEXT_STATUS[order.status];
  if (next === null) {
    throw new DomainError(409, `Order ${order.ref} is ${order.status} — no further transitions`);
  }
  if (target !== next) {
    throw new DomainError(422, 'Validation failed', [
      {
        field: 'status',
        message: `Cannot go from ${order.status} to ${target} — the only next step is ${next}`,
      },
    ]);
  }
  db.transaction(() => {
    db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(target, id);
    appendEvent(db, id, target, at ?? nowIso(), null, actor);
  })();
}

/**
 * Cancel an unshipped order and RESTORE its stock — decrement and
 * restore are exact mirrors, so cancel + re-place is stock-neutral.
 * Shipped/delivered orders cannot be cancelled (409): the goods left
 * the building, returns are out of scope. Paid orders cannot either (409)
 * until the payment has been given back (`undoPayment`).
 */
export function cancelOrder(db: Database.Database, id: number, actor: string, at?: string): void {
  const order = getOrder(db, id);
  if (order.status === 'cancelled') {
    throw new DomainError(409, `Order ${order.ref} is already cancelled`);
  }
  if (order.status === 'shipped' || order.status === 'delivered') {
    throw new DomainError(409, `Order ${order.ref} is ${order.status} and can no longer be cancelled`);
  }
  // Cancelling restores the stock and ends the order — and would leave the
  // customer's money with us and nothing to show for it: the refund comes
  // first, and says who gave it back when.
  if (order.paid_at) {
    throw new DomainError(409, `Order ${order.ref} is paid — refund the payment before cancelling it`);
  }
  const when = at ?? nowIso();
  db.transaction(() => {
    const restore = db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?');
    for (const line of orderLines(db, id)) restore.run(line.quantity, line.product_id);
    db.prepare("UPDATE orders SET status = 'cancelled', cancelled_at = ? WHERE id = ?").run(when, id);
    appendEvent(db, id, 'cancelled', when, msg('stock restored'), actor);
  })();
}

/** Record that payment arrived (manually, or from a future PSP webhook). */
export function markPaid(
  db: Database.Database,
  id: number,
  by: string,
  opts: { at?: string; paymentRef?: string } = {},
): void {
  const order = getOrder(db, id);
  if (order.status === 'cancelled') {
    throw new DomainError(409, `Order ${order.ref} is cancelled and cannot be marked paid`);
  }
  if (order.paid_at) {
    throw new DomainError(409, `Order ${order.ref} is already marked paid (${order.paid_at})`);
  }
  db.prepare('UPDATE orders SET paid_at = ?, paid_by = ?, payment_ref = ? WHERE id = ?').run(
    opts.at ?? nowIso(),
    by,
    opts.paymentRef ?? null,
    id,
  );
}

/**
 * Take a payment off an order: the money went back (`refund`), or it never
 * came (`correction`). The order is then open to be cancelled with its stock
 * returned; the payment stays readable in the refund row.
 *
 * With an `amount` below what is left of it, only that much went back: the
 * order stays paid, and what was given back so far is summed from the rows.
 */
export function undoPayment(
  db: Database.Database,
  id: number,
  input: { kind: 'refund' | 'correction'; date: string; reference: string; actor: string; amount?: number; at?: string },
): void {
  db.transaction(() => {
    const order = getOrder(db, id);
    if (!order.paid_at) throw new DomainError(409, `Order ${order.ref} is not marked paid`);
    const at = input.at ?? nowIso();
    const errors: FieldError[] = [];
    const paidOn = businessDate(new Date(order.paid_at));
    if (!isCalendarDay(input.date)) {
      errors.push({ field: 'date', message: 'date must be a day (YYYY-MM-DD)' });
    } else if (input.date > businessDate(new Date(at)) || input.date < paidOn) {
      errors.push({ field: 'date', message: `date must lie between the payment (${paidOn}) and today` });
    }
    if (input.reference.trim() === '' || input.reference.length > 200) {
      errors.push({ field: 'reference', message: 'reference is required (max 200 characters)' });
    }
    const left = computeTotals(orderLines(db, id), order.shipping_cents).gross_cents - order.refunded_cents;
    if (input.kind === 'correction' && order.refunded_cents > 0) {
      throw new DomainError(409, `${fmtEur(order.refunded_cents)} of this payment went back already — it did arrive; refund the rest instead`);
    }
    if (input.amount !== undefined && (input.kind === 'correction' || input.amount < 1 || input.amount > left)) {
      errors.push({ field: 'amount_cents', message: input.kind === 'correction' ? 'a correction takes the whole payment off' : `at most ${fmtEur(left)} can go back` });
    }
    if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);
    const partial = input.amount !== undefined && input.amount < left;
    recordRefund(db, order, { ...input, kind: partial ? 'partial' : input.kind, amount: input.amount ?? left, at });
    if (!partial) db.prepare('UPDATE orders SET paid_at = NULL, paid_by = NULL, payment_ref = NULL WHERE id = ?').run(id);
  })();
}

function recordRefund(
  db: Database.Database,
  order: OrderStoredRow,
  r: { kind: OrderRefund['kind']; date: string; reference: string; actor: string; amount: number; at: string },
): void {
  db.prepare(
    `INSERT INTO order_refunds (order_id, kind, refunded_on, amount_cents, reference, actor, at, paid_at, paid_by, payment_ref)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(order.id, r.kind, r.date, r.amount, r.reference.trim(), r.actor, r.at, order.paid_at, order.paid_by, order.payment_ref);
}

/** What went back of the payment that stands. */
export function refundedCents(db: Database.Database, id: number): number {
  return getOrder(db, id).refunded_cents;
}

/**
 * PS-08 says `total` of the order's online payment is back with the customer —
 * a part of it, or it would be `undoPayment`. Record what that is more, or
 * less, than what is on record.
 */
export function followPartialRefunds(db: Database.Database, id: number, total: number, reference: string, actor: string): void {
  const order = getOrder(db, id);
  const more = total - order.refunded_cents;
  if (more === 0 || !order.paid_at) return;
  const at = nowIso();
  recordRefund(db, order, { kind: more > 0 ? 'partial' : 'returned', amount: Math.abs(more), date: businessDate(new Date(at)), reference, actor, at });
}
