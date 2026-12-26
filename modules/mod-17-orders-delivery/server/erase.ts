import type Database from 'better-sqlite3';
import { orderDetail } from './orders.js';
import { ERASED, keepUntil, type ErasureReport } from './retention.js';

/**
 * Take a customer out of the orders (GDPR Art. 17), found by email address,
 * contact person or name. The order — number, lines, amounts, deliveries —
 * stays, without the person. Every order here was confirmed, so it is a
 * business letter: it stays whole while anything is open on it,
 * and then until the retention period is over.
 *
 * With `dryRun` it only says what it would do.
 */
export function eraseCustomer(db: Database.Database, subject: string, opts: { today: string; country: string | null; dryRun: boolean }): ErasureReport {
  return db.transaction((): ErasureReport => {
    const report: ErasureReport = { erased: [], kept: [] };
    const orders = db
      .prepare(
        `SELECT o.id, o.number,
                (SELECT MAX(at) FROM (SELECT o.created_at AS at
                   UNION ALL SELECT MAX(e.at) FROM order_events e WHERE e.order_id = o.id
                   UNION ALL SELECT MAX(n.invoiced_at) FROM delivery_notes n WHERE n.order_id = o.id)) AS last
           FROM orders o
          WHERE o.customer_email = @subject COLLATE NOCASE OR o.customer_contact = @subject COLLATE NOCASE OR o.customer_name = @subject COLLATE NOCASE
          ORDER BY o.id`,
      )
      .all({ subject }) as { id: number; number: string; last: string }[];
    for (const order of orders) {
      const { status } = orderDetail(db, order.id);
      const until = keepUntil(order.last, opts.country);
      if (status === 'open' || status === 'partially_delivered') {
        report.kept.push({ ref: order.number, until: null });
        continue;
      }
      if (opts.today <= until) {
        report.kept.push({ ref: order.number, until });
        continue;
      }
      report.erased.push(order.number);
      if (opts.dryRun) continue;
      db.prepare(
        `UPDATE orders SET customer_name = @e, customer_contact = NULL, customer_email = NULL, customer_vat_id = NULL, customer_address = NULL,
                customer_party_id = NULL, customer_source = NULL, customer_external_id = NULL, customer_reference = NULL, note = NULL,
                cancel_reason = CASE WHEN cancel_reason IS NULL THEN NULL ELSE @e END WHERE id = @id`,
      ).run({ e: ERASED, id: order.id });
      db.prepare("UPDATE order_events SET detail = ? WHERE order_id = ? AND type IN ('cancelled', 'delivery_cancelled')").run(ERASED, order.id);
      db.prepare('UPDATE delivery_notes SET note = NULL, cancel_reason = CASE WHEN cancel_reason IS NULL THEN NULL ELSE ? END WHERE order_id = ?').run(ERASED, order.id);
    }
    return report;
  })();
}
