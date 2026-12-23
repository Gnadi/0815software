import Database from 'better-sqlite3';

/**
 * Bring the tables of an existing database to the schema this build expects.
 *
 * `CREATE TABLE IF NOT EXISTS` does nothing for a table that is already there,
 * so a column or a CHECK added to the schema never reached an installed shop —
 * and the first checkout after the update failed on the missing column. ALTER
 * TABLE cannot help with a CHECK, so a table that differs is rebuilt the way
 * SQLite documents (https://sqlite.org/lang_altertable.html, section 7): new
 * table, copy, drop, rename, all in one transaction with foreign keys off and
 * checked again at the end.
 *
 * What the schema should be is read from the schema itself, built in memory:
 * there is no second list of columns to forget.
 *
 * @param fill per table and new column, the SQL expression for older rows;
 *             a new column without one gets its default (or NULL).
 */
export function bringForward(
  db: Database.Database,
  schema: string,
  fill: Record<string, Record<string, string>>,
): void {
  const tablesOf = (d: Database.Database) =>
    new Map(
      (
        d
          .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .all() as { name: string; sql: string }[]
      ).map((t) => [t.name, t.sql]),
    );
  const columnsOf = (d: Database.Database, table: string) =>
    (d.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);

  const model = new Database(':memory:');
  try {
    model.exec(schema);
    const existing = tablesOf(db);
    const outdated = [...tablesOf(model)].filter(([name, sql]) => {
      const have = existing.get(name);
      return have !== undefined && normalized(have) !== normalized(sql);
    });
    if (outdated.length === 0) return;

    // Off outside the transaction: the pragma is ignored inside one, and
    // dropping a parent table would otherwise delete its children's rows.
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        for (const [table, sql] of outdated) {
          const had = columnsOf(db, table);
          const wants = columnsOf(model, table);
          const lost = had.filter((c) => !wants.includes(c));
          if (lost.length > 0) {
            // A newer build wrote this database: stop instead of dropping data.
            throw new Error(`Table ${table} has columns this version does not know (${lost.join(', ')}) — was a newer version installed before?`);
          }
          const filled = wants.filter((c) => had.includes(c) || fill[table]?.[c] !== undefined);
          db.exec(sql.replace(/^CREATE TABLE\s+("?)\w+\1/, `CREATE TABLE "${table}__new"`));
          db.exec(
            `INSERT INTO "${table}__new" (${filled.join(', ')})
             SELECT ${filled.map((c) => (had.includes(c) ? c : fill[table]![c])).join(', ')} FROM "${table}"`,
          );
          db.exec(`DROP TABLE "${table}"`);
          db.exec(`ALTER TABLE "${table}__new" RENAME TO "${table}"`);
        }
        const broken = db.pragma('foreign_key_check') as unknown[];
        if (broken.length > 0) throw new Error(`Migration would leave ${broken.length} rows without their parent`);
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  } finally {
    model.close();
  }
}

/** Comments, spacing and the quotes a rename adds do not make a table a different one. */
function normalized(sql: string): string {
  return sql.replace(/--[^\n]*/g, '').replace(/"/g, '').replace(/\s+/g, ' ').trim();
}
