import type Database from 'better-sqlite3';

/**
 * Subject access and portability (GDPR Art. 15 / 20).
 *
 * A bank knows no e-mail address. Whoever paid or was paid is in the
 * statements by account and by name, so the subject may be an IBAN, a name or
 * — for the people who work with this service — the address they act under. A
 * name also finds namesakes: the person answering looks through the entries
 * before handing them over.
 *
 * Not in it: the bank conversations (`bank_exchanges`), which are signed and
 * encrypted envelopes, and the collected files, which hold the same entries.
 */

export interface SubjectExport {
  service: string;
  subject: string;
  exported_at: string;
  /** Empty when this service holds nothing about them — itself a real answer. */
  records: Record<string, unknown[]>;
}

export function exportSubject(db: Database.Database, subject: string, at: string): SubjectExport {
  const needle = subject.trim().toLowerCase();
  // Escaped: a bare "%" would otherwise hand back every entry.
  const like = `%${needle.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const iban = needle.replace(/\s/g, '').toUpperCase();
  const records: Record<string, unknown[]> = {
    statement_entries: db
      .prepare(
        `SELECT e.id, s.account_iban, e.booking_date, e.value_date, e.amount, e.currency, e.credit, e.status,
                e.counterparty_name, e.counterparty_iban, e.remittance, e.creditor_reference, e.end_to_end_id, e.additional_info
           FROM statement_entries e JOIN statements s ON s.id = e.statement_id
          WHERE e.counterparty_iban = ?
             OR LOWER(e.counterparty_name) LIKE ? ESCAPE '\\'
             OR LOWER(e.remittance) LIKE ? ESCAPE '\\'
             OR LOWER(e.additional_info) LIKE ? ESCAPE '\\'
          ORDER BY e.id`,
      )
      .all(iban, like, like, like),
    orders_created: db.prepare('SELECT public_id, msg_id, amount_minor, tx_count, created_at FROM orders WHERE LOWER(created_by) = ? ORDER BY id').all(needle),
    order_events: db.prepare('SELECT order_id, type, created_at FROM order_events WHERE LOWER(actor) = ? ORDER BY id').all(needle),
    connection_events: db.prepare('SELECT connection_id, type, created_at FROM connection_events WHERE LOWER(actor) = ? ORDER BY id').all(needle),
  };
  for (const [key, value] of Object.entries(records)) if (value.length === 0) delete records[key];
  return { service: 'ps-12-banking', subject: needle, exported_at: at, records };
}
