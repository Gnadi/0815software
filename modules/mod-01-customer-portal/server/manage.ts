import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type Database from 'better-sqlite3';
import { configFromEnv } from './config.js';
import { openDb } from './db.js';
import { eraseCustomer } from './erase.js';
import { importData, ImportError, NO_PASSWORD, normalizeEmail, resetPassword } from './import.js';
import { buildPlatform, type PlatformHooks } from './platform.js';

/**
 * The operator's side of the portal, as a command: its own screens are the
 * customers', and nobody else signs in there. Whoever may run it already holds
 * the database, so it asks for no password — but for a name, which goes on the
 * audit trail with every write.
 */
export const USAGE = `usage: node dist/server/server/manage.js <command> --by <your email>
  import <file.json>                               customers, orders and documents (README: "Getting data in")
  add-customer <email> --name <…> --company <…>    one customer; prints the first password
  reset-password <email>                           prints a new password and signs the customer out everywhere
  erase <email>                                    removes the customer with their orders and documents, for good
  list                                             every customer, and whether they can sign in (no --by)`;

class UsageError extends Error {}

function parse(argv: string[]): { command: string; target: string | undefined; options: Record<string, string> } {
  const positional: string[] = [];
  const options: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const value = argv[++i];
    if (!['by', 'name', 'company'].includes(name)) throw new UsageError(`unknown option ${arg}`);
    if (value === undefined || value.trim() === '' || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
    options[name] = value.trim();
  }
  if (positional.length > 2) throw new UsageError(`one thing at a time — what is "${positional[2]}"?`);
  return { command: positional[0] ?? '', target: positional[1], options };
}

/** Runs one command and returns what to print. Throws UsageError or ImportError. */
export async function manage(argv: string[], deps: { db: Database.Database; documentsDir: string; platform: PlatformHooks }): Promise<string[]> {
  const { db, documentsDir, platform } = deps;
  const { command, target, options } = parse(argv);

  if (command === 'list') {
    const rows = db.prepare('SELECT email, name, company, password_hash FROM customers ORDER BY email').all() as { email: string; name: string; company: string; password_hash: string }[];
    return rows.map((r) => `${r.email}\t${r.company}\t${r.name}\t${r.password_hash.startsWith('scrypt:') ? 'can sign in' : 'no password yet'}`);
  }
  if (!['import', 'add-customer', 'reset-password', 'erase'].includes(command)) throw new UsageError(command === '' ? 'no command given' : `unknown command "${command}"`);
  if (target === undefined) throw new UsageError(`${command} needs ${command === 'import' ? 'a file' : 'an email address'}`);
  const actor = options.by;
  if (actor === undefined) throw new UsageError('--by names who is doing this');

  if (command === 'import') {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(target, 'utf8'));
    } catch (err) {
      throw new ImportError([`${target} cannot be read as JSON: ${(err as Error).message}`]);
    }
    const report = importData(db, documentsDir, raw, dirname(resolve(target)));
    await platform.audit({
      actor,
      action: 'portal.imported',
      resource: 'mod-01-customer-portal:import',
      metadata: { customers_added: report.customers.added.length, customers_changed: report.customers.changed.length, orders_added: report.orders.added, orders_changed: report.orders.changed, documents_added: report.documents.added, documents_changed: report.documents.changed },
    });
    const waiting = (db.prepare('SELECT COUNT(*) AS n FROM customers WHERE password_hash = ?').get(NO_PASSWORD) as { n: number }).n;
    return [
      `customers: ${report.customers.added.length} new, ${report.customers.changed.length} changed`,
      `orders: ${report.orders.added} new, ${report.orders.changed} changed, ${report.orders.events} new timeline entries`,
      `documents: ${report.documents.added} new, ${report.documents.changed} changed`,
      ...(waiting > 0 ? [`${waiting} customer(s) cannot sign in yet — "list" shows them, "reset-password <email>" issues a password`] : []),
    ];
  }

  const email = normalizeEmail(target);
  if (email === null) throw new UsageError(`${target} is not an email address`);
  if (command === 'erase') {
    const gone = eraseCustomer(db, documentsDir, email);
    // By number: the trail must not keep the address that was just erased.
    await platform.audit({ actor, action: 'customer.erased', resource: `customer:${gone.customerId}`, metadata: { orders: gone.orders, documents: gone.documents } });
    return [
      `${email} is erased, with ${gone.orders} order(s) and ${gone.documents} document(s)`,
      'take them out of the file your ERP writes too, or the next import brings them back',
    ];
  }
  if (command === 'add-customer') {
    if (!options.name || !options.company) throw new UsageError('add-customer needs --name and --company');
    if (db.prepare('SELECT 1 FROM customers WHERE email = ?').get(email)) throw new ImportError([`${email} is already a customer`]);
    importData(db, documentsDir, { customers: [{ email, name: options.name, company: options.company }] }, '.');
  }
  const { customerId, password } = await resetPassword(db, email);
  await platform.audit({ actor, action: command === 'add-customer' ? 'customer.created' : 'password.reset', resource: `customer:${customerId}` });
  return [`${email} can sign in with this password — it is shown once, and changed under Account:`, password];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = configFromEnv();
  const db = openDb(config.databasePath);
  try {
    for (const line of await manage(process.argv.slice(2), { db, documentsDir: config.documentsDir, platform: buildPlatform(config.platform) })) console.log(line);
  } catch (err) {
    if (!(err instanceof UsageError) && !(err instanceof ImportError)) throw err;
    console.error(err.message);
    if (err instanceof UsageError) console.error(USAGE);
    else console.error('nothing was changed');
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
