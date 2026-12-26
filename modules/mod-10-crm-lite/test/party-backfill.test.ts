import { describe, expect, it } from 'vitest';
import { openDb } from '../server/db.js';
import { linkMissing } from '../server/party-backfill.js';

/** What PS-11 did not hear of while it was away is linked later (server/party-backfill.ts). */
describe('missing links to PS-11', () => {
  it('are made good once it answers — each row once, and no link is replaced', async () => {
    const db = openDb(':memory:');
    db.exec("INSERT INTO companies (id, name, created_at) VALUES (1, 'A', 'x'), (2, 'B', 'x'), (3, 'C', 'x')");
    db.exec('UPDATE companies SET party_id = 70 WHERE id = 1');
    const asked: string[] = [];
    let away = true;
    const resolve = async (row: { id: number; name: string }) => {
      asked.push(row.name);
      return away ? null : 100 + row.id;
    };
    expect(await linkMissing(db, 'companies', resolve)).toBe(0);
    expect(asked).toEqual(['B']); // away for one is away for all
    away = false;
    expect(await linkMissing(db, 'companies', resolve)).toBe(2);
    expect(await linkMissing(db, 'companies', resolve)).toBe(0);
    expect(asked).toEqual(['B', 'B', 'C']);
    expect(db.prepare('SELECT party_id FROM companies ORDER BY id').pluck().all()).toEqual([70, 102, 103]);
  });
});
