import type Database from 'better-sqlite3';
import { ERASED, keepUntil, type ErasureReport } from './retention.js';

/**
 * Take a buyer out of the shop (GDPR Art. 17): everything ordered or declared
 * under one email address. The order itself — number, lines, amounts, dates —
 * stays, without the person.
 *
 *   - An order that is still running, or whose money is still open, stays.
 *   - One cancelled before the shop confirmed or was paid for it never became
 *     a trade: nothing obliges the shop to keep it, so it goes at once.
 *   - Every other one stays until the retention period is over.
 *
 * With `dryRun` it only says what it would do.
 */
export function eraseBuyer(db: Database.Database, email: string, opts: { today: string; country: string | null; dryRun: boolean }): ErasureReport {
  return db.transaction((): ErasureReport => {
    const report: ErasureReport = { erased: [], kept: [] };
    const orders = db
      .prepare(
        `SELECT o.id, o.ref, o.status, o.paid_at,
                EXISTS (SELECT 1 FROM order_refunds r WHERE r.order_id = o.id) AS refunded,
                o.paid_at IS NOT NULL
                  OR EXISTS (SELECT 1 FROM order_refunds r WHERE r.order_id = o.id)
                  OR EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.status = 'confirmed')
                  OR EXISTS (SELECT 1 FROM order_payments p WHERE p.order_id = o.id AND p.status NOT IN ('failed', 'canceled'))
                  OR EXISTS (SELECT 1 FROM withdrawals w WHERE w.order_id = o.id) AS traded,
                EXISTS (SELECT 1 FROM withdrawals w WHERE w.order_id = o.id AND w.handled_at IS NULL)
                  OR EXISTS (SELECT 1 FROM order_payments p WHERE p.order_id = o.id AND (p.problem IS NOT NULL OR p.refund_pending_cents > 0)) AS waiting,
                (SELECT MAX(at) FROM (SELECT o.created_at AS at UNION ALL SELECT o.paid_at
                   UNION ALL SELECT MAX(e.at) FROM order_events e WHERE e.order_id = o.id
                   UNION ALL SELECT MAX(r.at) FROM order_refunds r WHERE r.order_id = o.id
                   UNION ALL SELECT MAX(w.handled_at) FROM withdrawals w WHERE w.order_id = o.id)) AS last
           FROM orders o WHERE o.email = ? COLLATE NOCASE ORDER BY o.id`,
      )
      .all(email) as { id: number; ref: string; status: string; paid_at: string | null; refunded: number; traded: number; waiting: number; last: string }[];

    for (const order of orders) {
      const closed = order.status === 'cancelled' || (order.status === 'delivered' && (order.paid_at !== null || order.refunded));
      if (!closed || order.waiting) {
        report.kept.push({ ref: order.ref, until: null });
        continue;
      }
      const until = keepUntil(order.last, opts.country);
      if (order.traded && opts.today <= until) {
        report.kept.push({ ref: order.ref, until });
        continue;
      }
      report.erased.push(order.ref);
      if (opts.dryRun) continue;
      db.prepare(
        `UPDATE orders SET customer_name = @e, email = @e, address = @e, vat_id = NULL,
                company = CASE WHEN company IS NULL THEN NULL ELSE @e END WHERE id = @id`,
      ).run({ e: ERASED, id: order.id });
      db.prepare('UPDATE order_events SET note = NULL WHERE order_id = ?').run(order.id);
      db.prepare('UPDATE withdrawals SET name = @e, email = @e, scope = @e WHERE order_id = @id').run({ e: ERASED, id: order.id });
      // Nothing is due to an address that is gone.
      db.prepare("INSERT OR IGNORE INTO mails_sent (kind, row_id, at) VALUES ('order', ?, ?)").run(order.id, order.last);
      db.prepare("INSERT OR IGNORE INTO mails_sent (kind, row_id, at) SELECT 'withdrawal', id, received_at FROM withdrawals WHERE order_id = ?").run(order.id);
    }

    // A declaration that named no order of this shop is nobody's voucher.
    const loose = db.prepare('SELECT id, order_ref, handled_at FROM withdrawals WHERE order_id IS NULL AND email = ? COLLATE NOCASE ORDER BY id').all(email) as {
      id: number;
      order_ref: string;
      handled_at: string | null;
    }[];
    for (const w of loose) {
      const ref = `withdrawal ${w.id}`;
      if (w.handled_at === null) {
        report.kept.push({ ref, until: null });
        continue;
      }
      report.erased.push(ref);
      if (opts.dryRun) continue;
      db.prepare('UPDATE withdrawals SET name = @e, email = @e, scope = @e, order_ref = @e WHERE id = @id').run({ e: ERASED, id: w.id });
      db.prepare("INSERT OR IGNORE INTO mails_sent (kind, row_id, at) VALUES ('withdrawal', ?, ?)").run(w.id, w.handled_at);
    }
    return report;
  })();
}
