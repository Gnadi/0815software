import Database from 'better-sqlite3';
import { resources, type FieldDef, type ResourceDef } from '../shared/resources.js';
import { bringUp } from './schema.js';
import { SCHEMA_VERSION } from './schema-version.js';

const IDENT = /^[a-z_][a-z0-9_]*$/;

function sqlType(field: FieldDef): string {
  switch (field.type) {
    case 'number':
      return 'REAL';
    case 'money':
    case 'boolean':
      return 'INTEGER';
    default:
      return 'TEXT';
  }
}

/**
 * Open (or create) the database and make sure one table per configured
 * resource exists. Table and column names come exclusively from the
 * resource config and are validated against a strict identifier pattern,
 * so interpolating them into DDL/DML is safe.
 */
export function openDb(path: string): Database.Database {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  // Every commit reaches the disk before it is confirmed; WAL's default does not promise that.
  db.pragma('synchronous = FULL');
  // What is erased is overwritten, not only unlinked — in the file and in every backup of it.
  db.pragma('secure_delete = ON');
  bringUp(db, SCHEMA_VERSION, schema);
  return db;
}

function schema(db: Database.Database): void {
  for (const resource of resources) {
    if (!IDENT.test(resource.name)) {
      throw new Error(`Invalid resource name in config: ${resource.name}`);
    }
    const columns = resource.fields.map((f) => {
      if (!IDENT.test(f.name) || f.name === 'id') {
        throw new Error(`Invalid field name in config: ${resource.name}.${f.name}`);
      }
      return `"${f.name}" ${sqlType(f)}`;
    });
    db.exec(
      `CREATE TABLE IF NOT EXISTS "${resource.name}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ${columns.join(',\n        ')}
      )`,
    );
    amountsInCents(db, resource, columns);
  }
}

/**
 * Amounts used to be euros in a REAL column, with whatever was typed behind the
 * comma — 0.30000000000000004 included. SQLite cannot change a column's type,
 * so the table is written anew, each amount rounded to its cent.
 */
function amountsInCents(db: Database.Database, resource: ResourceDef, columns: string[]): void {
  const stored = db.prepare('SELECT name, type FROM pragma_table_info(?)').all(resource.name) as { name: string; type: string }[];
  const euros = new Set(resource.fields.filter((f) => f.type === 'money' && stored.some((c) => c.name === f.name && c.type === 'REAL')).map((f) => f.name));
  if (euros.size === 0) return;
  const names = ['id', ...resource.fields.map((f) => f.name)];
  const table = `"${resource.name}"`;
  db.exec(`
    CREATE TABLE "${resource.name}__cents" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ${columns.join(',\n        ')}
      );
    INSERT INTO "${resource.name}__cents" (${names.map((n) => `"${n}"`).join(', ')})
      SELECT ${names.map((n) => (euros.has(n) ? `CASE WHEN ABS("${n}") < 1e13 THEN CAST(ROUND("${n}" * 100) AS INTEGER) END` : `"${n}"`)).join(', ')} FROM ${table};
    DROP TABLE ${table};
    ALTER TABLE "${resource.name}__cents" RENAME TO ${table};
  `);
}
