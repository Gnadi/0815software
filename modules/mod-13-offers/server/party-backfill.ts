import type Database from 'better-sqlite3';

/**
 * Links to PS-11 that are still missing (copy-in: MOD-04, 06, 10 and 13).
 *
 * A customer or supplier is written here whether or not PS-11 answers, and may
 * have been here before the stack had a PS-11 at all. Without the link a shell
 * that filters by that customer shows none of what is open. So the rows without
 * one are asked again: at start-up and every quarter of an hour.
 *
 * PS-11 finds the party by this module's own reference first, so asking twice
 * — or while the first answer is under way — makes no second one.
 */

const EVERY_MS = 15 * 60_000;

/** Link what has no link. Ends at the first row PS-11 does not answer: it is away for the others too. */
export async function linkMissing<T extends { id: number }>(
  db: Database.Database,
  table: 'customers' | 'suppliers' | 'companies',
  resolve: (row: T) => Promise<number | null>,
): Promise<number> {
  const set = db.prepare(`UPDATE ${table} SET party_id = ? WHERE id = ? AND party_id IS NULL`);
  let linked = 0;
  for (const row of db.prepare(`SELECT * FROM ${table} WHERE party_id IS NULL ORDER BY id`).all() as T[]) {
    const partyId = await resolve(row);
    if (partyId === null) break;
    linked += set.run(partyId, row.id).changes;
  }
  return linked;
}

export function startLinking<T extends { id: number }>(
  db: Database.Database,
  table: 'customers' | 'suppliers' | 'companies',
  resolve: (row: T) => Promise<number | null>,
): void {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void linkMissing(db, table, resolve)
      .then((n) => {
        if (n > 0) console.log(`[party] ${n} of the ${table} linked to PS-11`);
      })
      .catch((err: unknown) => console.warn('[party] linking to PS-11 failed:', err))
      .finally(() => {
        running = false;
      });
  };
  run();
  setInterval(run, EVERY_MS).unref();
}
