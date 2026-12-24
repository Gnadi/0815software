import type Database from 'better-sqlite3';

/**
 * History that cannot be rewritten, held by the database rather than by every
 * line of code that will ever touch it. That no route changes a payment or a
 * stock movement is true today; a repair script or a later upgrade that does
 * would move a balance of last year without a trace. It fails here instead.
 *
 * A trigger stops our own mistakes, not somebody with the database file: they
 * can drop it. An upgrade that really must rewrite such a table drops the
 * trigger, says why, and this puts it back.
 */
export interface AppendOnly {
  /** Columns that carry a state of the row and may change. */
  mayChange?: string[];
  /** Columns an erasure empties: they may become NULL or `(erased)`, and nothing else. */
  erasable?: string[];
  /** Goes when its parent does (ON DELETE CASCADE), and only then: [parent table, our column]. */
  goesWith?: [parent: string, column: string];
  /** May be deleted, by a retention period or an erasure. */
  deletable?: true;
}

/** Call it last in the schema: an upgrade before it may still fill a new column. */
export function appendOnly(db: Database.Database, tables: Record<string, AppendOnly>): void {
  for (const [table, rule] of Object.entries(tables)) {
    const columns = (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).map((c) => c.name);
    if (columns.length === 0) throw new Error(`append-only: there is no table ${table}`);
    const { mayChange = [], erasable = [] } = rule;
    for (const name of [...mayChange, ...erasable]) if (!columns.includes(name)) throw new Error(`append-only: ${table} has no column ${name}`);
    const fixed = columns.filter((c) => !mayChange.includes(c) && !erasable.includes(c));
    put(db, `${table}_no_update`, `BEFORE UPDATE OF ${fixed.map((c) => `"${c}"`).join(', ')} ON ${table}
      BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END`);
    if (erasable.length > 0) {
      const other = erasable.map((c) => `(NEW."${c}" IS NOT OLD."${c}" AND NEW."${c}" IS NOT NULL AND NEW."${c}" <> '(erased)')`).join(' OR ');
      put(db, `${table}_only_erased`, `BEFORE UPDATE OF ${erasable.map((c) => `"${c}"`).join(', ')} ON ${table}
      WHEN ${other} BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END`);
    }
    // The parent's row is gone before a cascade reaches its children.
    const when = rule.goesWith ? `WHEN EXISTS (SELECT 1 FROM ${rule.goesWith[0]} WHERE id = OLD.${rule.goesWith[1]}) ` : '';
    if (!rule.deletable) {
      put(db, `${table}_no_delete`, `BEFORE DELETE ON ${table}
      ${when}BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END`);
    }
  }
}

/** Written anew only when it differs — a column was added — so that a start changes nothing. */
function put(db: Database.Database, name: string, body: string): void {
  const sql = `CREATE TRIGGER ${name} ${body}`;
  const found = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").pluck().get(name);
  if (found === sql) return;
  if (found !== undefined) db.exec(`DROP TRIGGER ${name}`);
  db.exec(sql);
}
