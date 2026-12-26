import type Database from 'better-sqlite3';

/**
 * Links to PS-11 that were made to the wrong company (copy-in, MOD-04 and
 * MOD-13).
 *
 * Until 2026-12 a shared email outvoted a VAT id: a customer whose bookkeeper
 * also works for another company was linked to that company, and a link is
 * never looked at again. Another VAT id AND another name is another company;
 * one of the two alone is not — companies move and rename themselves. PS-11
 * judges by the same rule and has the last word: records somebody merged there
 * stay merged.
 */

export interface MasterParty {
  id: number;
  name: string;
  vat_id: string | null;
}

export interface LinkedCustomer {
  id: number;
  name: string;
  contact_person: string | null;
  email: string | null;
  vat_id: string | null;
  address: string | null;
  party_id: number;
}

const vat = (value: string | null): string => (value ?? '').replace(/[\s.-]+/g, '').toUpperCase();
const plain = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export function isAnotherCompany(a: { name: string; vat_id: string | null }, b: { name: string; vat_id: string | null }): boolean {
  return vat(a.vat_id) !== '' && vat(b.vat_id) !== '' && vat(a.vat_id) !== vat(b.vat_id) && plain(a.name) !== plain(b.name);
}

/**
 * Find the customers whose link contradicts the master record and have PS-11
 * resolve them again. Run at start-up, off the request path; with nothing
 * wrong it only reads. Returns the ids it re-linked.
 */
export async function repairPartyLinks(
  db: Database.Database,
  masterCustomers: () => Promise<MasterParty[] | null>,
  resolve: (customer: LinkedCustomer) => Promise<number | null>,
): Promise<number[]> {
  const suspects = db.prepare("SELECT * FROM customers WHERE party_id IS NOT NULL AND vat_id IS NOT NULL AND vat_id <> '' ORDER BY id").all() as LinkedCustomer[];
  if (suspects.length === 0) return [];
  const parties = new Map((await masterCustomers())?.map((p) => [p.id, p]));
  const repaired: number[] = [];
  for (const customer of suspects) {
    const party = parties.get(customer.party_id);
    if (!party || !isAnotherCompany(customer, party)) continue;
    const partyId = await resolve(customer);
    if (partyId === null || partyId === customer.party_id) continue;
    // Only if it is still the link that was judged.
    const { changes } = db.prepare('UPDATE customers SET party_id = ? WHERE id = ? AND party_id = ?').run(partyId, customer.id, customer.party_id);
    if (changes > 0) repaired.push(customer.id);
  }
  return repaired;
}
