import type Database from 'better-sqlite3';
import type { FieldError, GoodsIssue } from '../shared/types.js';
import { DomainError, nowIso, round3, stockLevel } from './ledger.js';
import { usableFor } from './reservations.js';

/**
 * Goods issue for a delivery in another module — the stock side of a
 * delivery note (MOD-17). A machine call, but always on behalf of the person
 * who wrote the delivery note, who is recorded.
 *
 * - **All or nothing.** Every SKU must exist and every line must be covered
 *   by the stock in the warehouse; otherwise nothing is booked and the
 *   refusal names each line. Stock never goes below zero here, as with an
 *   adjustment.
 * - **Once per delivery.** UNIQUE (source, reference): a retry, or a second
 *   attempt after a timeout, returns the first booking instead of issuing
 *   the goods twice.
 * - **Ledger only.** One negative `goods_issue` movement per product, with
 *   the delivery note number as reference. Levels stay `SUM(quantity)`.
 * - **Taken back, not deleted.** A cancelled delivery note writes the opposite
 *   movements, once; its number cannot be issued again.
 */

export interface GoodsIssueInput {
  source: string;
  reference: string;
  warehouseCode: string;
  actor: string;
  lines: { sku: string; quantity: number }[];
  /** The order this delivery belongs to: its reservation is what the issue uses. */
  orderReference?: string | null;
}

function issueById(db: Database.Database, id: number): GoodsIssue {
  const row = db
    .prepare(
      `SELECT g.id, g.source, g.reference, w.code AS warehouse_code, g.actor, g.created_at, g.warehouse_id
         FROM goods_issues g JOIN warehouses w ON w.id = g.warehouse_id WHERE g.id = ?`,
    )
    .get(id) as Omit<GoodsIssue, 'lines'> & { warehouse_id: number };
  // The movements this issue wrote: its reference, warehouse, timestamp and
  // the "<source> · <actor>" note it stamped — two sources may reuse a number.
  const lines = db
    .prepare(
      `SELECT p.sku, m.product_id, -m.quantity AS quantity FROM movements m JOIN products p ON p.id = m.product_id
        WHERE m.type = 'goods_issue' AND m.reference = ? AND m.warehouse_id = ? AND m.created_at = ? AND m.note = ?
        ORDER BY m.id`,
    )
    .all(row.reference, row.warehouse_id, row.created_at, `${row.source} · ${row.actor}`) as GoodsIssue['lines'];
  const { warehouse_id: _w, ...issue } = row;
  return { ...issue, lines: lines.map((l) => ({ ...l, quantity: round3(l.quantity) })) };
}

export function recordGoodsIssue(db: Database.Database, input: GoodsIssueInput): { issue: GoodsIssue; replayed: boolean } {
  return db.transaction(() => {
    const existing = db
      .prepare('SELECT id FROM goods_issues WHERE source = ? AND reference = ?')
      .get(input.source, input.reference) as { id: number } | undefined;
    if (existing && isCancelled(db, existing.id)) throw new DomainError(409, `${input.reference} was cancelled — it issues nothing any more`);
    if (existing) return { issue: issueById(db, existing.id), replayed: true };

    const errors: FieldError[] = [];
    const warehouse = db.prepare('SELECT id FROM warehouses WHERE code = ?').get(input.warehouseCode) as { id: number } | undefined;
    if (!warehouse) errors.push({ field: 'warehouse_code', message: `There is no warehouse ${input.warehouseCode}` });
    if (input.lines.length === 0) errors.push({ field: 'lines', message: 'A goods issue issues at least one line' });

    // The same SKU on two lines is issued once, summed — and checked summed.
    const byProduct = new Map<number, { sku: string; quantity: number; index: number }>();
    input.lines.forEach((line, i) => {
      const product = db.prepare('SELECT id FROM products WHERE sku = ?').get(line.sku) as { id: number } | undefined;
      if (!product) {
        errors.push({ field: `lines[${i}].sku`, message: `There is no product with SKU ${line.sku}` });
        return;
      }
      const seen = byProduct.get(product.id);
      byProduct.set(product.id, { sku: line.sku, quantity: round3((seen?.quantity ?? 0) + line.quantity), index: seen?.index ?? i });
    });
    if (warehouse) {
      // What other orders reserved first is not this delivery's to take.
      const own = input.orderReference ? { source: input.source, reference: input.orderReference } : undefined;
      for (const [productId, line] of byProduct) {
        const level = stockLevel(db, productId, warehouse.id);
        const usable = Math.min(level, usableFor(db, productId, warehouse.id, level, own));
        const heldForOthers = round3(level - usable);
        if (usable < line.quantity) {
          errors.push({
            field: `lines[${line.index}].quantity`,
            message:
              heldForOthers > 0
                ? `Only ${usable} of ${line.sku} in ${input.warehouseCode} are free (${level} on hand, ${heldForOthers} reserved for other orders), not ${line.quantity}`
                : `Only ${level} of ${line.sku} in ${input.warehouseCode}, not ${line.quantity}`,
          });
        }
      }
    }
    if (errors.length > 0) throw new DomainError(422, 'The goods cannot be issued', errors);

    const at = nowIso();
    const info = db
      .prepare('INSERT INTO goods_issues (source, reference, warehouse_id, actor, created_at, order_reference) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.source, input.reference, warehouse!.id, input.actor, at, input.orderReference ?? null);
    const insert = db.prepare(
      `INSERT INTO movements (product_id, warehouse_id, type, quantity, reference, note, actor, created_at)
       VALUES (?, ?, 'goods_issue', ?, ?, ?, ?, ?)`,
    );
    for (const [productId, line] of byProduct) {
      insert.run(productId, warehouse!.id, -line.quantity, input.reference, `${input.source} · ${input.actor}`, input.actor, at);
    }
    return { issue: issueById(db, Number(info.lastInsertRowid)), replayed: false };
  })();
}

const isCancelled = (db: Database.Database, id: number): boolean =>
  db.prepare('SELECT cancelled_at FROM goods_issues WHERE id = ?').pluck().get(id) !== null;

/**
 * Take a goods issue back because its delivery note was cancelled: one opposite
 * movement per product, into the warehouse it left. `booked` is false when no
 * such issue was ever booked — nothing to do, and no error: the caller may not
 * know whether its booking arrived.
 */
export function cancelGoodsIssue(
  db: Database.Database,
  input: { source: string; reference: string; actor: string },
): { booked: boolean; issue: GoodsIssue | null; replayed: boolean } {
  return db.transaction(() => {
    const row = db
      .prepare('SELECT id, warehouse_id FROM goods_issues WHERE source = ? AND reference = ?')
      .get(input.source, input.reference) as { id: number; warehouse_id: number } | undefined;
    if (!row) return { booked: false, issue: null, replayed: false };
    const issue = issueById(db, row.id);
    if (isCancelled(db, row.id)) return { booked: true, issue, replayed: true };
    const at = nowIso();
    const insert = db.prepare(
      `INSERT INTO movements (product_id, warehouse_id, type, quantity, reference, note, actor, created_at)
       VALUES (?, ?, 'goods_issue', ?, ?, ?, ?, ?)`,
    );
    // Its own note: `issueById` and the reservations read what LEFT by the issue's.
    for (const line of issue.lines) {
      insert.run(line.product_id, row.warehouse_id, line.quantity, input.reference, `${input.source} · cancelled · ${input.actor}`, input.actor, at);
    }
    db.prepare('UPDATE goods_issues SET cancelled_at = ?, cancelled_by = ? WHERE id = ?').run(at, input.actor, row.id);
    return { booked: true, issue, replayed: false };
  })();
}
