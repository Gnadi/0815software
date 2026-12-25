import type Database from 'better-sqlite3';
import type { ContactErasure } from '../shared/types.js';
import { getSupplier } from './purchase-orders.js';
import { msg } from '../shared/i18n.js';
import { ERASED, keepUntil } from './retention.js';

/**
 * Take the person a supplier is reached through out of procurement (GDPR
 * Art. 17). The supplier stays: it is the other side of every purchase order.
 *
 * Contact, email and notes go at once, whatever is on order — they are master
 * data and on no voucher, so no law keeps them. Free text on a document can
 * name the person too ("agreed with Ms … by phone") and follows the document:
 *   - a purchase order with its receipts, its approvals and the quote it came
 *     from stays as long as the order has to (server/retention.ts), and while
 *     it is not closed. This module does not know the company's country and
 *     takes the longest period, ten years;
 *   - a quote that won nothing goes with the decision: no trade came of it.
 * The text of an RFQ went to every supplier invited, and names none of them.
 */
export function eraseSupplierContact(db: Database.Database, id: number, { today, dryRun }: { today: string; dryRun: boolean }): ContactErasure {
  return db.transaction((): ContactErasure => {
    const supplier = getSupplier(db, id);
    const report: ContactErasure = {
      fields: (['contact', 'email', 'notes'] as const).filter((f) => supplier[f] !== null),
      erased: [],
      kept: [],
      not_reached: [],
    };
    /** Free text that is there, and not gone already. */
    const text = (column: string) => `${column} IS NOT NULL AND ${column} <> '${ERASED}'`;
    /** Empties `sql`'s rows and reports `ref`, or says until when it stays. `until` null: not closed yet. */
    const settle = (ref: string, until: string | null, empty: () => void) => {
      if (until === null || until >= today) report.kept.push({ ref, until });
      else {
        report.erased.push(ref);
        if (!dryRun) empty();
      }
    };

    const orders = db
      .prepare(
        `SELECT p.id, p.number, p.closed_at FROM purchase_orders p
          WHERE p.supplier_id = @id AND (${text('p.note')}
             OR EXISTS (SELECT 1 FROM goods_receipts r WHERE r.po_id = p.id AND ${text('r.note')})
             OR EXISTS (SELECT 1 FROM approvals a WHERE a.po_id = p.id AND ${text('a.note')})
             OR EXISTS (SELECT 1 FROM quotes q JOIN rfqs f ON f.id = q.rfq_id WHERE f.awarded_po_id = p.id AND q.supplier_id = p.supplier_id AND ${text('q.note')}))
          ORDER BY p.id`,
      )
      .all({ id }) as { id: number; number: string; closed_at: string | null }[];
    for (const po of orders) {
      settle(po.number, po.closed_at === null ? null : keepUntil(po.closed_at, null), () => {
        const p = { po: po.id, supplier: id };
        db.prepare(`UPDATE purchase_orders SET note = '${ERASED}' WHERE id = @po AND ${text('note')}`).run(p);
        db.prepare(`UPDATE goods_receipts SET note = '${ERASED}' WHERE po_id = @po AND ${text('note')}`).run(p);
        db.prepare(`UPDATE approvals SET note = '${ERASED}' WHERE po_id = @po AND ${text('note')}`).run(p);
        db.prepare(
          `UPDATE quotes SET note = '${ERASED}' WHERE supplier_id = @supplier AND ${text('note')} AND rfq_id IN (SELECT id FROM rfqs WHERE awarded_po_id = @po)`,
        ).run(p);
      });
    }

    const quotes = db
      .prepare(
        `SELECT q.id, q.rfq_id, f.status FROM quotes q JOIN rfqs f ON f.id = q.rfq_id
          WHERE q.supplier_id = ? AND f.awarded_supplier_id IS NOT q.supplier_id AND ${text('q.note')} ORDER BY q.id`,
      )
      .all(id) as { id: number; rfq_id: number; status: string }[];
    for (const q of quotes) {
      // '' lies before every day: nothing keeps it.
      settle(msg(`quote on RFQ #${q.rfq_id}`), q.status === 'open' ? null : '', () => db.prepare('UPDATE quotes SET note = ? WHERE id = ?').run(ERASED, q.id));
    }

    if (!dryRun) db.prepare('UPDATE suppliers SET contact = NULL, email = NULL, notes = NULL WHERE id = ?').run(id);
    return report;
  })();
}
