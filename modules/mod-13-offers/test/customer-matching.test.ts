import { beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { openDb } from '../server/db.js';
import { repairPartyLinks } from '../server/party-links.js';
import { resolveLocalCustomer } from '../server/transfer-import.js';
import type { DocumentTransfer } from '../shared/transfer.js';

/**
 * Which customer an imported document goes to. A VAT id or a PS-11 party is an
 * identity; an email or a name is a hint that must not outvote one — the
 * document would go to the wrong company.
 */
let db: Database.Database;
beforeEach(() => {
  db = openDb(':memory:');
});

const EMAIL = 'office@steuerberater.example';

function add(name: string, email: string | null, vatId: string | null, partyId: number | null = null): number {
  return Number(
    db.prepare("INSERT INTO customers (name, email, vat_id, party_id, created_at) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')").run(name, email, vatId, partyId).lastInsertRowid,
  );
}

const incoming = (name: string, email: string | null, vatId: string | null, partyId: number | null = null): number =>
  resolveLocalCustomer(db, { customer: { name, email, vat_id: vatId, address_lines: [] } } as unknown as DocumentTransfer, partyId);

describe('matching an imported customer', () => {
  it('a shared email does not outvote a different VAT id', () => {
    const alpha = add('Alpha GmbH', EMAIL, 'ATU11111111');
    const beta = incoming('Beta GmbH', EMAIL, 'ATU 2222 2222');
    expect(beta).not.toBe(alpha);
    expect(incoming('Beta', EMAIL, 'ATU22222222')).toBe(beta);
    expect(db.prepare('SELECT vat_id FROM customers WHERE id = ?').get(alpha)).toEqual({ vat_id: 'ATU11111111' });
  });

  it('nor a different PS-11 party', () => {
    const alpha = add('Alpha GmbH', EMAIL, null, 1);
    expect(incoming('Alpha GmbH', EMAIL, null, 2)).not.toBe(alpha);
  });

  it('the same name with another VAT id is another company', () => {
    const vienna = add('Bäckerei Huber', null, 'ATU11111111');
    expect(incoming('Bäckerei Huber', null, 'ATU22222222')).not.toBe(vienna);
  });

  it('looks past the wrong company to the right one with the same email', () => {
    add('Alpha GmbH', EMAIL, 'ATU11111111');
    const beta = add('Beta GmbH', EMAIL, null);
    expect(incoming('Beta GmbH', EMAIL, 'ATU22222222')).toBe(beta);
  });

  it('where nothing contradicts, email and name still match and fill in what is missing', () => {
    const alpha = add('Alpha GmbH', EMAIL, null);
    expect(incoming('Alpha', EMAIL, 'ATU11111111', 7)).toBe(alpha);
    expect(db.prepare('SELECT vat_id, party_id FROM customers WHERE id = ?').get(alpha)).toEqual({ vat_id: 'ATU11111111', party_id: 7 });
    expect(incoming('Alpha GmbH', null, null)).toBe(alpha);
  });
});

describe('links an older version made to the wrong company', () => {
  const parties = [
    { id: 1, name: 'Alpha GmbH', vat_id: 'ATU11111111' },
    { id: 5, name: 'Gamma GmbH', vat_id: null },
  ];

  it('are made anew, and only those', async () => {
    const alpha = add('Alpha GmbH', EMAIL, 'ATU11111111', 1);
    const beta = add('Beta GmbH', EMAIL, 'ATU22222222', 1);
    const renamed = add('Alpha Holding', null, 'ATU 1111 1111', 1);
    const moved = add('Alpha GmbH', null, 'DE999999999', 1);
    const gamma = add('Gamma', null, 'ATU33333333', 5);
    const asked: number[] = [];
    const resolve = async (c: { id: number }) => (asked.push(c.id), 9);
    expect(await repairPartyLinks(db, async () => parties, resolve)).toEqual([beta]);
    expect(asked).toEqual([beta]);
    const links = db.prepare('SELECT id, party_id FROM customers ORDER BY id').all();
    expect(links).toEqual([[alpha, 1], [beta, 9], [renamed, 1], [moved, 1], [gamma, 5]].map(([id, party_id]) => ({ id, party_id })));
  });

  it('stay as they are while PS-11 is down, absent or keeps the merged record', async () => {
    const beta = add('Beta GmbH', EMAIL, 'ATU22222222', 1);
    expect(await repairPartyLinks(db, async () => null, async () => 9)).toEqual([]);
    expect(await repairPartyLinks(db, async () => parties, async () => null)).toEqual([]);
    expect(await repairPartyLinks(db, async () => parties, async () => 1)).toEqual([]);
    expect(db.prepare('SELECT party_id FROM customers WHERE id = ?').get(beta)).toEqual({ party_id: 1 });
  });

  it('do not catch the next document of the company they name', () => {
    const beta = add('Beta GmbH', EMAIL, 'ATU22222222', 1);
    const alpha = incoming('Alpha GmbH', EMAIL, 'ATU11111111', 1);
    expect(alpha).not.toBe(beta);
    // And Beta's own next document corrects its link.
    expect(incoming('Beta GmbH', EMAIL, 'ATU22222222', 9)).toBe(beta);
    expect(db.prepare('SELECT party_id FROM customers WHERE id = ?').get(beta)).toEqual({ party_id: 9 });
  });
});
