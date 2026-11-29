import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDb } from '../server/db.js';
import { cancelOrder, createDeliveryNote, createOrder, listOrders, orderDetail, type OrderInput } from '../server/orders.js';
import type { OrderRow } from '../shared/types.js';

/**
 * The order list reads lines, deliveries and note counts for every order in
 * one grouped query each rather than three statements per order. Each listed
 * row must be exactly the row the order's own detail derives.
 */

let db: Database.Database;

const order = (name: string, quantities: number[]): OrderInput => ({
  orderDate: '2026-05-04',
  customer: { name, contactPerson: null, email: null, vatId: null, addressLines: [] },
  customerReference: null,
  note: null,
  lines: quantities.map((quantity, i) => ({ description: `Item ${i + 1}`, quantity, unitPriceCents: 1999, discountPercent: i * 5, vatRate: 20 })),
});

const rowOf = (id: number): OrderRow => {
  const d = orderDetail(db, id);
  return { id: d.id, number: d.number, status: d.status, order_date: d.order_date, customer_name: d.customer_name, customer_reference: d.customer_reference, source_reference: d.source_reference, totals: d.totals, delivery_note_count: d.delivery_note_count, created_at: d.created_at };
};

beforeEach(() => {
  db = openDb(':memory:');
  const open = createOrder(db, order('Open GmbH', [2, 1]), 'mia');
  const partly = createOrder(db, order('Partly AG', [3, 0.3]), 'mia');
  const full = createOrder(db, order('Full KG', [1.5]), 'mia');
  const cancelled = createOrder(db, order('Gone OG', [4]), 'mia');
  const linesOf = (id: number) => orderDetail(db, id).lines.map((l) => l.id);
  const [p1, p2] = linesOf(partly);
  createDeliveryNote(db, partly, { deliveredOn: '2026-05-05', note: null, lines: [{ orderLineId: p1!, quantity: 1 }, { orderLineId: p2!, quantity: 0.1 }] }, 'mia', '2026-05-05');
  createDeliveryNote(db, partly, { deliveredOn: '2026-05-06', note: null, lines: [{ orderLineId: p2!, quantity: 0.2 }] }, 'mia', '2026-05-06');
  createDeliveryNote(db, full, { deliveredOn: '2026-05-06', note: null, lines: [{ orderLineId: linesOf(full)[0]!, quantity: 1.5 }] }, 'mia', '2026-05-06');
  createDeliveryNote(db, cancelled, { deliveredOn: '2026-05-06', note: null, lines: [{ orderLineId: linesOf(cancelled)[0]!, quantity: 1 }] }, 'mia', '2026-05-06');
  cancelOrder(db, cancelled, 'customer withdrew', 'mia');
  void open;
});

describe('the order list reads in bulk', () => {
  it('every listed row equals the row its detail derives, in the same order', () => {
    const rows = listOrders(db);
    expect(rows.map((r) => r.status)).toEqual(['cancelled', 'delivered', 'partially_delivered', 'open']);
    expect(rows).toEqual(rows.map((r) => rowOf(r.id)));
    expect(rows.map((r) => r.delivery_note_count)).toEqual([1, 1, 2, 0]);
  });

  it('filters by status and search over the derived rows', () => {
    expect(listOrders(db, { status: 'partially_delivered' }).map((r) => r.customer_name)).toEqual(['Partly AG']);
    expect(listOrders(db, { search: 'full' }).map((r) => r.status)).toEqual(['delivered']);
  });

  it('what was delivered of a line is found through an index', () => {
    const plan = (db.prepare('EXPLAIN QUERY PLAN SELECT SUM(quantity) FROM delivery_note_lines WHERE order_line_id = 1').all() as { detail: string }[]).map((r) => r.detail).join('\n');
    expect(plan).toMatch(/idx_delivery_note_lines_line/);
  });
});
