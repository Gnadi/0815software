import type Database from 'better-sqlite3';
import type { PlatformHooks } from './platform.js';

/**
 * What PS-11 is told about a supplier it has no link for yet
 * (server/party-backfill.ts asks for one after the other).
 *
 * The supplier is read again when its turn comes: the pass took its list
 * before the first answer, and a contact erased since must not be sent out.
 */
export function supplierResolver(db: Database.Database, platform: Pick<PlatformHooks, 'resolveParty'>) {
  return async ({ id }: { id: number }): Promise<number | null> => {
    const s = db.prepare('SELECT name, contact, email FROM suppliers WHERE id = ?').get(id) as { name: string; contact: string | null; email: string | null } | undefined;
    if (!s) return null; // deleted meanwhile; the next pass goes on without it
    return platform.resolveParty({ name: s.name, contactPerson: s.contact, email: s.email, localId: id });
  };
}
