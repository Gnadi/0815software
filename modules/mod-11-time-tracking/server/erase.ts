import type Database from 'better-sqlite3';
import { keepUntil, ERASED } from './retention.js';
import { DomainError, getEmployee } from './tracking.js';

/**
 * Take a person who has left out of the time records (GDPR Art. 17).
 *
 * Hours, absences, flexitime and expenses are what wages and the books are
 * made from, so nothing goes before the retention period of the newest of
 * them is over (server/retention.ts). After it, what stays is numbers: minutes
 * per project and amounts per claim, on "Former employee 7" — the hours are
 * also the customer's project history. What was written about the person or by
 * them, the pictures of their receipts and their bank account go.
 */

/** The newest day anything on this person was recorded for or decided; null: nothing is. */
function lastRecord(db: Database.Database, id: number): string | null {
  const { last } = db
    .prepare(
      `SELECT MAX(day) AS last FROM (
         SELECT MAX(entry_date) AS day FROM time_entries WHERE employee_id = @id
         UNION ALL SELECT MAX(end_date) FROM leave_requests WHERE employee_id = @id
         UNION ALL SELECT MAX(effective_date) FROM flex_entries WHERE employee_id = @id
         UNION ALL SELECT MAX(year) || '-12-31' FROM leave_entitlements WHERE employee_id = @id
         UNION ALL SELECT MAX(substr(end_local, 1, 10)) FROM expense_trips WHERE employee_id = @id
         UNION ALL SELECT MAX(travel_date) FROM expense_mileage WHERE employee_id = @id
         UNION ALL SELECT MAX(receipt_date) FROM expense_receipts WHERE employee_id = @id
         UNION ALL SELECT MAX(substr(e.at, 1, 10)) FROM expense_claim_events e JOIN expense_claims c ON c.id = e.claim_id WHERE c.employee_id = @id
         UNION ALL SELECT MAX(substr(created_at, 1, 10)) FROM timesheet_events WHERE employee_id = @id)`,
    )
    .get({ id }) as { last: string | null };
  return last;
}

const isErased = (name: string, id: number): boolean => name === `Former employee ${id}`;

export function eraseEmployee(db: Database.Database, id: number, opts: { today: string; country: string | null }): void {
  db.transaction(() => {
    const person = getEmployee(db, id);
    if (isErased(person.name, id)) throw new DomainError(409, 'This person has already been erased');
    const last = lastRecord(db, id);
    if (last === null) throw new DomainError(409, 'Nothing is recorded for this person — delete the entry instead');
    const until = keepUntil(last, opts.country);
    if (opts.today <= until) {
      throw new DomainError(409, `The newest record of ${person.name} is from ${last}: payroll and expense records have to be kept until ${until}`);
    }
    const open = db.prepare("SELECT number FROM expense_claims WHERE employee_id = ? AND status IN ('submitted', 'approved') LIMIT 1").get(id) as { number: string } | undefined;
    if (open) throw new DomainError(409, `Claim ${open.number} is still open — pay or reject it first`);

    const run = (sql: string) => db.prepare(sql).run({ id, erased: ERASED });
    run('DELETE FROM timers WHERE employee_id = @id');
    run('UPDATE time_entries SET note = NULL WHERE employee_id = @id');
    run('UPDATE time_entry_events SET before = NULL, after = NULL WHERE employee_id = @id');
    run('UPDATE timesheet_events SET note = NULL WHERE employee_id = @id');
    run('UPDATE leave_requests SET note = NULL, decision_note = NULL WHERE employee_id = @id');
    run('UPDATE leave_events SET note = NULL WHERE request_id IN (SELECT id FROM leave_requests WHERE employee_id = @id)');
    run('UPDATE leave_entitlements SET note = NULL WHERE employee_id = @id');
    run('UPDATE flex_entries SET note = NULL WHERE employee_id = @id');
    run('UPDATE work_schedules SET note = NULL WHERE employee_id = @id');
    run('UPDATE reminders_sent SET to_address = @erased WHERE employee_id = @id');
    run('UPDATE expense_trips SET purpose = @erased, destination = @erased, note = NULL WHERE employee_id = @id');
    run('UPDATE expense_mileage SET from_place = @erased, to_place = @erased, purpose = @erased WHERE employee_id = @id');
    run('DELETE FROM expense_files WHERE receipt_id IN (SELECT id FROM expense_receipts WHERE employee_id = @id)');
    run('UPDATE expense_receipts SET merchant = @erased, description = NULL, rksv_code = NULL, rksv_key = NULL WHERE employee_id = @id');
    run('UPDATE expense_claims SET title = @erased, decision_note = NULL WHERE employee_id = @id');
    run('UPDATE expense_claim_events SET note = NULL WHERE claim_id IN (SELECT id FROM expense_claims WHERE employee_id = @id)');
    run('DELETE FROM expense_bank_accounts WHERE employee_id = @id');

    // Their own steps on their own records carry their address. What they did
    // to a colleague's stays with the colleague's record, and its period.
    if (person.email !== null) {
      const own = 'employee_id = @id';
      const ofClaim = 'claim_id IN (SELECT id FROM expense_claims WHERE employee_id = @id)';
      const ofLeave = 'request_id IN (SELECT id FROM leave_requests WHERE employee_id = @id)';
      for (const [table, column, where] of [
        ['time_entry_events', 'actor', own],
        ['timesheet_events', 'actor', own],
        ['timer_events', 'actor', own],
        ['leave_requests', 'created_by', own],
        ['leave_events', 'actor', ofLeave],
        ['expense_trips', 'created_by', own],
        ['expense_mileage', 'created_by', own],
        ['expense_receipts', 'created_by', own],
        ['expense_claims', 'submitted_by', own],
        ['expense_claim_events', 'actor', ofClaim],
      ] as const) {
        db.prepare(`UPDATE ${table} SET ${column} = @erased WHERE ${where} AND ${column} = @email COLLATE NOCASE`).run({ id, erased: ERASED, email: person.email });
      }
    }
    db.prepare('UPDATE employees SET name = ?, email = NULL WHERE id = ?').run(`Former employee ${id}`, id);
  })();
}
