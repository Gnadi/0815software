import type Database from 'better-sqlite3';
import type { ContactErasure } from '../shared/types.js';
import { DomainError } from './ledger.js';
import { ERASED, keepUntil } from './retention.js';

/**
 * Take the person a supplier is reached through out of the master data (GDPR
 * Art. 17). The supplier stays: it is the other side of every purchase order,
 * and the ledger points at those.
 *
 * The email address goes at once, whatever is on order — it is on no voucher,
 * so no law keeps it. The reason a purchase order was closed for can name
 * somebody and is part of that order, so it stays as long as the order has to
 * (server/retention.ts). This module does not know the company's country and
 * takes the longest period, ten years.
 */
export function eraseSupplierContact(db: Database.Database, id: number, { today, dryRun }: { today: string; dryRun: boolean }): ContactErasure {
  return db.transaction((): ContactErasure => {
    const supplier = db.prepare('SELECT email FROM suppliers WHERE id = ?').get(id) as { email: string | null } | undefined;
    if (!supplier) throw new DomainError(404, 'Supplier not found');
    const report: ContactErasure = { fields: supplier.email === null ? [] : ['email'], erased: [], kept: [], not_reached: [] };
    const orders = db
      .prepare('SELECT id, po_number, closed_at FROM purchase_orders WHERE supplier_id = ? AND close_reason IS NOT NULL AND close_reason <> ? ORDER BY id')
      .all(id, ERASED) as { id: number; po_number: string; closed_at: string }[];
    const empty = db.prepare('UPDATE purchase_orders SET close_reason = ? WHERE id = ?');
    for (const o of orders) {
      const until = keepUntil(o.closed_at, null);
      if (until >= today) report.kept.push({ ref: o.po_number, until });
      else {
        report.erased.push(o.po_number);
        if (!dryRun) empty.run(ERASED, o.id);
      }
    }
    if (!dryRun) db.prepare('UPDATE suppliers SET email = NULL WHERE id = ?').run(id);
    return report;
  })();
}
