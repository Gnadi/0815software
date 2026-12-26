import type Database from 'better-sqlite3';
import { businessDate } from './business-date.js';
import { houseLanguage } from './language.js';
import type { Page, PageResult } from './paging.js';
import { lineNetCents, milli, QTY_SCALE, totalsOf } from '../shared/money.js';
import type {
  DeliveryNote,
  DeliveryNoteLine,
  FieldError,
  OrderDetail,
  OrderEvent,
  OrderLine,
  OrderRow,
  OrderStatus,
  StoredOrderStatus,
} from '../shared/types.js';

/** A refusal the API maps to a status code and `{ error, details }`. */
export class DomainError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: FieldError[],
  ) {
    super(message);
  }
}

/** Today in the business time zone — not the UTC day, which lags until 01:00/02:00. */
export const todayIso = (): string => businessDate();
const nowIso = (): string => new Date().toISOString();

// ── Numbering ──────────────────────────────────────────────────────────

const PREFIX = { order: 'AB', delivery_note: 'LS' } as const;

/**
 * The next number of a kind, gapless per year. Called inside the
 * transaction that writes the document, so a refused document consumes no
 * number and two concurrent ones cannot get the same.
 */
function nextNumber(db: Database.Database, kind: keyof typeof PREFIX, date: string): string {
  const year = Number(date.slice(0, 4));
  db.prepare(
    `INSERT INTO counters (kind, year, last_seq) VALUES (?, ?, 1)
     ON CONFLICT (kind, year) DO UPDATE SET last_seq = last_seq + 1`,
  ).run(kind, year);
  const { last_seq } = db.prepare('SELECT last_seq FROM counters WHERE kind = ? AND year = ?').get(kind, year) as { last_seq: number };
  return `${PREFIX[kind]}-${year}-${String(last_seq).padStart(4, '0')}`;
}

// ── Reading — everything about delivery is derived here ────────────────

interface OrderStored {
  id: number;
  number: string;
  status: StoredOrderStatus;
  order_date: string;
  customer_name: string;
  customer_contact: string | null;
  customer_email: string | null;
  customer_vat_id: string | null;
  customer_address: string | null;
  customer_party_id: number | null;
  customer_source: string | null;
  customer_external_id: string | null;
  customer_reference: string | null;
  source_reference: string | null;
  source_accepted_at: string | null;
  note: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  created_at: string;
  created_by: string;
  reservation_status: 'reserved' | 'short' | 'failed' | 'released' | null;
  reservation_note: string | null;
  reservation_at: string | null;
}

interface LineStored {
  id: number;
  order_id: number;
  position: number;
  description: string;
  quantity: number;
  unit_price_cents: number;
  discount_percent: number;
  vat_rate: number;
  sku: string | null;
}

interface NoteStored {
  id: number;
  number: string;
  order_id: number;
  delivered_on: string;
  note: string | null;
  created_at: string;
  created_by: string;
  invoiced_at: string | null;
  invoice_reference: string | null;
  stock_status: 'booked' | 'failed' | null;
  stock_warehouse: string | null;
  stock_at: string | null;
  stock_error: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  stock_returned_at: string | null;
  stock_return_error: string | null;
  request_key?: string | null;
  language?: string;
}

export function getOrderStored(db: Database.Database, id: number): OrderStored {
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as OrderStored | undefined;
  if (!row) throw new DomainError(404, 'Order not found');
  return row;
}

function deliveredByLine(db: Database.Database, orderId: number): Map<number, number> {
  const rows = db
    .prepare(
      `SELECT dl.order_line_id, SUM(dl.quantity) AS delivered
         FROM delivery_note_lines dl JOIN delivery_notes dn ON dn.id = dl.delivery_note_id
        WHERE dn.order_id = ? AND dn.cancelled_at IS NULL GROUP BY dl.order_line_id`,
    )
    .all(orderId) as { order_line_id: number; delivered: number }[];
  return new Map(rows.map((r) => [r.order_line_id, r.delivered]));
}

function linesOf(db: Database.Database, order: OrderStored): OrderLine[] {
  const rows = db.prepare('SELECT * FROM order_lines WHERE order_id = ? ORDER BY position').all(order.id) as LineStored[];
  return deriveLines(order, rows, deliveredByLine(db, order.id));
}

function deriveLines(order: OrderStored, rows: readonly LineStored[], delivered: ReadonlyMap<number, number>): OrderLine[] {
  return rows.map((row) => {
    const done = delivered.get(row.id) ?? 0;
    const left = Math.max(0, milli(row.quantity) - milli(done)) / QTY_SCALE;
    return {
      id: row.id,
      position: row.position,
      description: row.description,
      quantity: row.quantity,
      unit_price_cents: row.unit_price_cents,
      discount_percent: row.discount_percent,
      vat_rate: row.vat_rate,
      sku: row.sku,
      net_cents: lineNetCents(row),
      delivered_quantity: milli(done) / QTY_SCALE,
      remaining_quantity: order.status === 'cancelled' ? 0 : left,
    };
  });
}

function statusOf(stored: StoredOrderStatus, lines: OrderLine[]): OrderStatus {
  if (stored === 'cancelled') return 'cancelled';
  const anyDelivered = lines.some((l) => l.delivered_quantity > 0);
  if (lines.every((l) => milli(l.delivered_quantity) >= milli(l.quantity))) return 'delivered';
  return anyDelivered ? 'partially_delivered' : 'open';
}

function noteLines(db: Database.Database, noteId: number): DeliveryNoteLine[] {
  return db
    .prepare(
      `SELECT dl.order_line_id, ol.position, ol.description, ol.sku, dl.quantity
         FROM delivery_note_lines dl JOIN order_lines ol ON ol.id = dl.order_line_id
        WHERE dl.delivery_note_id = ? ORDER BY ol.position`,
    )
    .all(noteId) as DeliveryNoteLine[];
}

function toNote(db: Database.Database, row: NoteStored, orderNumber: string): DeliveryNote {
  const { request_key: _key, language: _language, ...note } = row;
  return { ...note, order_number: orderNumber, lines: noteLines(db, row.id) };
}

function noteCount(db: Database.Database, orderId: number): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM delivery_notes WHERE order_id = ? AND cancelled_at IS NULL').get(orderId) as { n: number }).n;
}

function toRow(order: OrderStored, lines: OrderLine[], n: number): OrderRow {
  return {
    id: order.id,
    number: order.number,
    status: statusOf(order.status, lines),
    order_date: order.order_date,
    customer_name: order.customer_name,
    customer_reference: order.customer_reference,
    source_reference: order.source_reference,
    totals: totalsOf(lines),
    delivery_note_count: n,
    created_at: order.created_at,
  };
}

export interface OrderFilter {
  status?: OrderStatus;
  search?: string;
}

// What each line has delivered — only through a note of the line's own
// order, the same rows deliveredByLine sums for one order.
const DELIVERED_SQL = `SELECT dl.order_line_id, SUM(dl.quantity) AS delivered
    FROM delivery_note_lines dl
    JOIN delivery_notes dn ON dn.id = dl.delivery_note_id AND dn.cancelled_at IS NULL
    JOIN order_lines ol ON ol.id = dl.order_line_id AND ol.order_id = dn.order_id`;

/**
 * `statusOf` in SQL, so the status filter runs before LIMIT: quantities are
 * compared in thousandths, as `milli` compares them, and an order with no
 * line short is delivered.
 */
const STATUS_SQL = `CASE
    WHEN o.status = 'cancelled' THEN 'cancelled'
    WHEN NOT EXISTS (SELECT 1 FROM order_lines l LEFT JOIN (${DELIVERED_SQL} GROUP BY dl.order_line_id) d ON d.order_line_id = l.id
                      WHERE l.order_id = o.id AND ROUND(COALESCE(d.delivered, 0) * ${QTY_SCALE}) < ROUND(l.quantity * ${QTY_SCALE}))
      THEN 'delivered'
    WHEN EXISTS (SELECT 1 FROM order_lines l JOIN (${DELIVERED_SQL} GROUP BY dl.order_line_id) d ON d.order_line_id = l.id
                  WHERE l.order_id = o.id AND ROUND(d.delivered * ${QTY_SCALE}) > 0)
      THEN 'partially_delivered'
    ELSE 'open' END`;

function orderWhere(filter: OrderFilter): { where: string; params: Record<string, unknown> } {
  const term = filter.search?.trim();
  const clauses: string[] = [];
  const params: Record<string, unknown> = {};
  if (term) {
    clauses.push("(o.number LIKE @s ESCAPE '\\' OR o.customer_name LIKE @s ESCAPE '\\')");
    params.s = `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  }
  if (filter.status) {
    clauses.push(`${STATUS_SQL} = @status`);
    params.status = filter.status;
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/** Rows for these orders with three grouped reads, not three per order. */
function rowsFor(db: Database.Database, orders: OrderStored[]): OrderRow[] {
  if (orders.length === 0) return [];
  const ids = orders.map((o) => o.id).join(', '); // integers from the database
  const linesByOrder = new Map<number, LineStored[]>();
  for (const line of db.prepare(`SELECT * FROM order_lines WHERE order_id IN (${ids}) ORDER BY order_id, position`).all() as LineStored[]) {
    linesByOrder.set(line.order_id, [...(linesByOrder.get(line.order_id) ?? []), line]);
  }
  const delivered = new Map(
    (db.prepare(`${DELIVERED_SQL} WHERE dn.order_id IN (${ids}) GROUP BY dl.order_line_id`).all() as { order_line_id: number; delivered: number }[]).map(
      (r) => [r.order_line_id, r.delivered],
    ),
  );
  const notes = new Map(
    (db.prepare(`SELECT order_id, COUNT(*) AS n FROM delivery_notes WHERE order_id IN (${ids}) AND cancelled_at IS NULL GROUP BY order_id`).all() as { order_id: number; n: number }[]).map(
      (r) => [r.order_id, r.n],
    ),
  );
  return orders.map((o) => toRow(o, deriveLines(o, linesByOrder.get(o.id) ?? [], delivered), notes.get(o.id) ?? 0));
}

/** Every matching order — what a page and `ordersToDeliver` are held to by the tests. */
export function listOrders(db: Database.Database, filter: OrderFilter = {}): OrderRow[] {
  const { where, params } = orderWhere(filter);
  return rowsFor(db, db.prepare(`SELECT o.* FROM orders o ${where} ORDER BY o.number DESC, o.id DESC`).all(params) as OrderStored[]);
}

/** The orders with something left to deliver — for the shell summary; most of the book is long delivered. */
export function ordersToDeliver(db: Database.Database, range: { from?: string; to?: string }): OrderRow[] {
  const orders = db
    .prepare(
      `SELECT o.* FROM orders o
        WHERE o.status <> 'cancelled' AND (@from IS NULL OR o.order_date >= @from) AND (@to IS NULL OR o.order_date <= @to)
          AND ${STATUS_SQL} IN ('open', 'partially_delivered')
        ORDER BY o.number DESC, o.id DESC`,
    )
    .all({ from: range.from ?? null, to: range.to ?? null }) as OrderStored[];
  return rowsFor(db, orders);
}

/** One page of the order list, and how many orders match in all. */
export function listOrdersPage(db: Database.Database, filter: OrderFilter, page: Page): PageResult<OrderRow> {
  const { where, params } = orderWhere(filter);
  const orders = db
    .prepare(`SELECT o.* FROM orders o ${where} ORDER BY o.number DESC, o.id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: page.limit, offset: page.offset }) as OrderStored[];
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM orders o ${where}`).get(params) as { total: number };
  return { rows: rowsFor(db, orders), total };
}

export function orderDetail(db: Database.Database, id: number): OrderDetail {
  const order = getOrderStored(db, id);
  const lines = linesOf(db, order);
  const notes = db.prepare('SELECT * FROM delivery_notes WHERE order_id = ? ORDER BY id').all(id) as NoteStored[];
  const events = db
    .prepare('SELECT id, type, detail, actor, at FROM order_events WHERE order_id = ? ORDER BY id')
    .all(id) as OrderEvent[];
  return {
    ...toRow(order, lines, noteCount(db, id)),
    customer: {
      name: order.customer_name,
      contact_person: order.customer_contact,
      email: order.customer_email,
      vat_id: order.customer_vat_id,
      address_lines: order.customer_address ? order.customer_address.split('\n') : [],
    },
    note: order.note,
    lines,
    delivery_notes: notes.map((n) => toNote(db, n, order.number)),
    cancelled_at: order.cancelled_at,
    cancel_reason: order.cancel_reason,
    created_by: order.created_by,
    events,
    reservation:
      order.reservation_status === null
        ? null
        : { status: order.reservation_status, note: order.reservation_note, at: order.reservation_at! },
  };
}

export function getDeliveryNote(db: Database.Database, id: number): DeliveryNote {
  const row = db.prepare('SELECT * FROM delivery_notes WHERE id = ?').get(id) as NoteStored | undefined;
  if (!row) throw new DomainError(404, 'Delivery note not found');
  return toNote(db, row, getOrderStored(db, row.order_id).number);
}

/** The language an order's confirmation or a delivery note went out in: its PDF is drawn again in that one. */
export function languageOf(db: Database.Database, document: 'orders' | 'delivery_notes', id: number): string {
  return db.prepare(`SELECT language FROM ${document} WHERE id = ?`).pluck().get(id) as string;
}

export function deliveryNoteByNumber(db: Database.Database, number: string): DeliveryNote {
  const row = db.prepare('SELECT id FROM delivery_notes WHERE number = ?').get(number) as { id: number } | undefined;
  if (!row) throw new DomainError(404, 'Delivery note not found');
  return getDeliveryNote(db, row.id);
}

/** The customer identity an order came with — passed on to billing unchanged. */
/** The offer an order was confirmed from, as `<module>:<number>`, taken apart; null when it was entered here. */
export function offerOf(db: Database.Database, orderId: number): { module: string; reference: string } | null {
  const source = getOrderStored(db, orderId).source_reference;
  const at = source?.indexOf(':') ?? -1;
  return source === null || at < 1 ? null : { module: source.slice(0, at), reference: source.slice(at + 1) };
}

export function customerIdentity(db: Database.Database, orderId: number): { party_id: number | null; source: string | null; external_id: string | null; accepted_at: string | null } {
  const o = getOrderStored(db, orderId);
  return { party_id: o.customer_party_id, source: o.customer_source, external_id: o.customer_external_id, accepted_at: o.source_accepted_at };
}

// ── Writing ────────────────────────────────────────────────────────────

function record(db: Database.Database, orderId: number, type: string, detail: string | null, actor: string): void {
  db.prepare('INSERT INTO order_events (order_id, type, detail, actor, at) VALUES (?, ?, ?, ?, ?)').run(orderId, type, detail, actor, nowIso());
}

export interface OrderLineInput {
  description: string;
  quantity: number;
  unitPriceCents: number;
  discountPercent: number;
  vatRate: number;
  sku?: string | null;
}

export interface OrderInput {
  orderDate: string;
  customer: {
    name: string;
    contactPerson: string | null;
    email: string | null;
    vatId: string | null;
    addressLines: string[];
    partyId?: number | null;
    source?: string | null;
    externalId?: string | null;
  };
  customerReference: string | null;
  note: string | null;
  lines: OrderLineInput[];
  /** "<module>:<reference>" when the order came from another module. */
  sourceReference?: string | null;
  sourceAcceptedAt?: string | null;
}

/**
 * Write an order. It is confirmed as it is written — numbered, and its lines
 * fixed: what the customer ordered does not change afterwards. A different
 * order is a cancellation and a new one.
 */
export function createOrder(db: Database.Database, input: OrderInput, actor: string): number {
  return db.transaction((): number => {
    const number = nextNumber(db, 'order', input.orderDate);
    const c = input.customer;
    const info = db
      .prepare(
        `INSERT INTO orders (number, order_date, customer_name, customer_contact, customer_email, customer_vat_id,
                             customer_address, customer_party_id, customer_source, customer_external_id,
                             customer_reference, source_reference, source_accepted_at, note, created_at, created_by, language)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        number,
        input.orderDate,
        c.name,
        c.contactPerson,
        c.email,
        c.vatId,
        c.addressLines.length > 0 ? c.addressLines.join('\n') : null,
        c.partyId ?? null,
        c.source ?? null,
        c.externalId ?? null,
        input.customerReference,
        input.sourceReference ?? null,
        input.sourceAcceptedAt ?? null,
        input.note,
        nowIso(),
        actor,
        houseLanguage(),
      );
    const id = Number(info.lastInsertRowid);
    const insert = db.prepare(
      `INSERT INTO order_lines (order_id, position, description, quantity, unit_price_cents, discount_percent, vat_rate, sku)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    input.lines.forEach((l, i) => insert.run(id, i + 1, l.description, l.quantity, l.unitPriceCents, l.discountPercent, l.vatRate, l.sku ?? null));
    record(db, id, 'confirmed', input.sourceReference ? `from ${input.sourceReference}` : null, actor);
    return id;
  })();
}

/**
 * Cancel what is still to be delivered. Delivery notes already written stay
 * — they happened, and may be billed — but no further one can be.
 */
export function cancelOrder(db: Database.Database, id: number, reason: string, actor: string): void {
  db.transaction(() => {
    const order = getOrderStored(db, id);
    if (order.status === 'cancelled') throw new DomainError(409, `${order.number} is already cancelled`);
    if (statusOf(order.status, linesOf(db, order)) === 'delivered') {
      throw new DomainError(409, `${order.number} is fully delivered — there is nothing left to cancel`);
    }
    db.prepare("UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancel_reason = ? WHERE id = ?").run(nowIso(), reason, id);
    record(db, id, 'cancelled', reason, actor);
  })();
}

export interface DeliveryInput {
  deliveredOn: string | null;
  note: string | null;
  lines: { orderLineId: number; quantity: number }[];
  /** The form's own key, new for every form: the same submission twice is one delivery. */
  requestKey?: string | null;
}

/**
 * The delivery note this very submission already wrote — its answer got lost
 * and it was sent again. Under the same key but with other quantities it is
 * not the same delivery: refused, naming the note, instead of dropping either.
 */
export function deliveryOfRequest(db: Database.Database, orderId: number, input: DeliveryInput): DeliveryNote | null {
  if (!input.requestKey) return null;
  const row = db.prepare('SELECT id FROM delivery_notes WHERE order_id = ? AND request_key = ?').get(orderId, input.requestKey) as { id: number } | undefined;
  if (!row) return null;
  const note = getDeliveryNote(db, row.id);
  const same =
    note.lines.length === input.lines.length &&
    input.lines.every((l) => note.lines.some((n) => n.order_line_id === l.orderLineId && milli(n.quantity) === milli(l.quantity)));
  if (!same) throw new DomainError(409, `This form already wrote ${note.number}, with other quantities — reload the order`);
  return note;
}

/**
 * Write a delivery note: what left on which day. Never more of a line than is
 * still open on the order — partial deliveries add up to the order, not past
 * it — and never on a cancelled order. Numbered and fixed as it is written.
 */
export function createDeliveryNote(db: Database.Database, orderId: number, input: DeliveryInput, actor: string, today = todayIso()): DeliveryNote {
  return db.transaction((): DeliveryNote => {
    const order = getOrderStored(db, orderId);
    if (order.status === 'cancelled') throw new DomainError(409, `${order.number} is cancelled — nothing more is delivered on it`);
    const lines = linesOf(db, order);
    const errors: FieldError[] = [];
    const deliveredOn = input.deliveredOn ?? today;
    if (deliveredOn < order.order_date) {
      errors.push({ field: 'delivered_on', message: `A delivery cannot predate its order (${order.order_date})` });
    }
    if (deliveredOn > today) errors.push({ field: 'delivered_on', message: 'A delivery note records a delivery that happened — not one in the future' });
    if (input.lines.length === 0) errors.push({ field: 'lines', message: 'A delivery note delivers at least one line' });
    const seen = new Set<number>();
    input.lines.forEach((l, i) => {
      const line = lines.find((x) => x.id === l.orderLineId);
      if (!line) {
        errors.push({ field: `lines[${i}].order_line_id`, message: `${order.number} has no such line` });
        return;
      }
      if (seen.has(l.orderLineId)) errors.push({ field: `lines[${i}].order_line_id`, message: `Line ${line.position} appears twice` });
      seen.add(l.orderLineId);
      if (milli(l.quantity) > milli(line.remaining_quantity)) {
        errors.push({
          field: `lines[${i}].quantity`,
          message: `Line ${line.position} has ${line.remaining_quantity} left to deliver, not ${l.quantity}`,
        });
      }
    });
    if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);

    const number = nextNumber(db, 'delivery_note', deliveredOn);
    const info = db
      .prepare('INSERT INTO delivery_notes (number, order_id, delivered_on, note, created_at, created_by, request_key, language) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(number, orderId, deliveredOn, input.note, nowIso(), actor, input.requestKey ?? null, houseLanguage());
    const noteId = Number(info.lastInsertRowid);
    const insert = db.prepare('INSERT INTO delivery_note_lines (delivery_note_id, order_line_id, quantity) VALUES (?, ?, ?)');
    for (const l of input.lines) insert.run(noteId, l.orderLineId, l.quantity);
    record(db, orderId, 'delivered', number, actor);
    return getDeliveryNote(db, noteId);
  })();
}

/**
 * Take back a delivery note that was written wrongly — twice, or with the
 * wrong quantities. It keeps its number and its lines and says who cancelled
 * it and why; its quantities are open on the order again. Billed already, the
 * invoice goes first: cancelled there, MOD-04 withdraws itself here.
 */
export function cancelDeliveryNote(db: Database.Database, id: number, reason: string, actor: string): DeliveryNote {
  return db.transaction((): DeliveryNote => {
    const note = getDeliveryNote(db, id);
    if (note.cancelled_at !== null) throw new DomainError(409, `${note.number} is already cancelled`);
    if (note.invoiced_at !== null) {
      throw new DomainError(409, `${note.number} is billed as ${note.invoice_reference} — delete that draft or cancel that invoice first`);
    }
    db.prepare('UPDATE delivery_notes SET cancelled_at = ?, cancelled_by = ?, cancel_reason = ? WHERE id = ?').run(nowIso(), actor, reason, id);
    record(db, note.order_id, 'delivery_cancelled', `${note.number}: ${reason}`, actor);
    return getDeliveryNote(db, id);
  })();
}

/** What MOD-03 answered when a cancelled note's goods were to go back. */
export function recordStockReturn(db: Database.Database, noteId: number, outcome: { booked: boolean } | { error: string }, actor: string): DeliveryNote {
  const note = getDeliveryNote(db, noteId);
  const error = 'error' in outcome ? outcome.error : null;
  db.transaction(() => {
    db.prepare('UPDATE delivery_notes SET stock_returned_at = ?, stock_return_error = ? WHERE id = ?').run(error === null ? nowIso() : null, error, noteId);
    if (error !== null) record(db, note.order_id, 'stock_return_failed', `${note.number}: ${error}`, actor);
    else if ('booked' in outcome && outcome.booked) record(db, note.order_id, 'stock_returned', `${note.number}`, actor);
  })();
  return getDeliveryNote(db, noteId);
}

/**
 * A billing module took a delivery over. Recorded once: a second call (a
 * retry, a replayed import) changes nothing and is not an error, because the
 * billing side is itself idempotent on the delivery note number.
 */
export function markInvoiced(db: Database.Database, number: string, reference: string, actor: string): DeliveryNote {
  return db.transaction((): DeliveryNote => {
    const note = deliveryNoteByNumber(db, number);
    if (note.invoiced_at === null) {
      db.prepare('UPDATE delivery_notes SET invoiced_at = ?, invoice_reference = ? WHERE id = ?').run(nowIso(), reference, note.id);
      record(db, note.order_id, 'invoiced', `${number} → ${reference}`, actor);
    }
    return getDeliveryNote(db, note.id);
  })();
}

/**
 * The invoice that billed a delivery is gone — its draft deleted, or
 * cancelled — so the delivery is open to be billed again. Only for the
 * reference recorded: a late message about an earlier invoice must not
 * reopen a delivery that has been billed anew.
 */
export function withdrawInvoice(db: Database.Database, number: string, reference: string, actor: string): DeliveryNote {
  return db.transaction((): DeliveryNote => {
    const note = deliveryNoteByNumber(db, number);
    if (note.invoiced_at !== null && note.invoice_reference === reference) {
      db.prepare('UPDATE delivery_notes SET invoiced_at = NULL, invoice_reference = NULL WHERE id = ?').run(note.id);
      record(db, note.order_id, 'invoice_withdrawn', `${number} ← ${reference}`, actor);
    }
    return getDeliveryNote(db, note.id);
  })();
}

/**
 * Map an order line to a MOD-03 article — or unmap it (null). Not a change
 * to what was ordered: the article number only decides which stock a
 * delivery issues, so it may be set after confirmation (an offer carries
 * none) and affects the delivery notes written from then on.
 */
export function setLineSku(db: Database.Database, orderId: number, lineId: number, sku: string | null, actor: string): void {
  db.transaction(() => {
    const order = getOrderStored(db, orderId);
    const line = db.prepare('SELECT * FROM order_lines WHERE id = ? AND order_id = ?').get(lineId, orderId) as LineStored | undefined;
    if (!line) throw new DomainError(404, 'Order line not found');
    if (order.status === 'cancelled') throw new DomainError(409, `${order.number} is cancelled — nothing more is delivered on it`);
    if (line.sku === sku) return;
    db.prepare('UPDATE order_lines SET sku = ? WHERE id = ?').run(sku, lineId);
    record(db, orderId, 'sku', `line ${line.position}: ${line.sku ?? '—'} → ${sku ?? '—'}`, actor);
  })();
}

/** What MOD-03 answered for a delivery note's goods issue. */
export function recordStock(
  db: Database.Database,
  noteId: number,
  outcome: { status: 'booked'; warehouse: string } | { status: 'failed'; warehouse: string | null; error: string },
  actor: string,
): DeliveryNote {
  const note = getDeliveryNote(db, noteId);
  db.transaction(() => {
    db.prepare('UPDATE delivery_notes SET stock_status = ?, stock_warehouse = ?, stock_at = ?, stock_error = ? WHERE id = ?').run(
      outcome.status,
      outcome.warehouse,
      nowIso(),
      outcome.status === 'failed' ? outcome.error : null,
      noteId,
    );
    record(
      db,
      note.order_id,
      outcome.status === 'booked' ? 'stock_booked' : 'stock_failed',
      outcome.status === 'booked' ? `${note.number} from ${outcome.warehouse}` : `${note.number}: ${outcome.error}`,
      actor,
    );
  })();
  return getDeliveryNote(db, noteId);
}

/** What MOD-03 answered about an order's reservation — with the person, on the history. */
export function recordReservation(
  db: Database.Database,
  orderId: number,
  status: 'reserved' | 'short' | 'failed' | 'released',
  note: string | null,
  actor: string,
): void {
  const before = getOrderStored(db, orderId);
  db.transaction(() => {
    db.prepare('UPDATE orders SET reservation_status = ?, reservation_note = ?, reservation_at = ? WHERE id = ?').run(status, note, nowIso(), orderId);
    // The same answer again (after every delivery) is no news for the history.
    if (before.reservation_status !== status || before.reservation_note !== note) record(db, orderId, `stock_${status}`, note, actor);
  })();
}
