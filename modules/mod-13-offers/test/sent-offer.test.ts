import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb } from '../server/db.js';
import { createDraft, decideOffer, finalizeOffer, languageOf, listOffers, offerDetail, senderOf, withdrawOffer } from '../server/offers.js';
import { writerIn } from '../server/document-language.js';
import { renderOfferPdf } from '../server/pdf.js';

/** A sent offer is a letter that is out: nothing that changes later changes it. */
const SELLER = { name: 'Alt & Sohn', addressLines: ['Altgasse 1'], vatId: 'ATU1', email: 'a@b.example' };
const OFFER = { customerId: 1, title: 'Work', validUntil: '2030-01-31', intro: null, terms: null, lines: [{ description: 'Work', quantity: 1, unitPriceCents: 100, vatRate: 20, discountPercent: 0 }] };

function withDatabase(run: (path: string) => void): void {
  const work = mkdtempSync(join(tmpdir(), 'offers-'));
  try {
    run(join(work, 'data.db'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
const CUSTOMER = "INSERT INTO customers (id, name, address, created_at) VALUES (1, 'Alt GmbH', 'Altgasse 1', 'x')";

describe('a sent offer', () => {
  it('keeps its recipient and our letterhead; a draft follows both', async () => {
    const db = openDb(':memory:');
    db.exec(CUSTOMER);
    const sent = createDraft(db, OFFER, 'a');
    const draft = createDraft(db, OFFER, 'a');
    finalizeOffer(db, sent, { sentDate: '2030-01-01', actor: 'a', sender: SELLER });
    db.exec("UPDATE customers SET name = 'Neu GmbH', address = 'Neugasse 2'");

    expect(offerDetail(db, sent).recipient).toEqual({ name: 'Alt GmbH', contact_person: null, email: null, vat_id: null, address: 'Altgasse 1' });
    expect(offerDetail(db, draft).recipient.name).toBe('Neu GmbH');
    expect(senderOf(db, sent)).toEqual(SELLER);
    expect(senderOf(db, draft)).toBeNull();
    const pdf = renderOfferPdf(offerDetail(db, sent), SELLER, await writerIn('en')).toString('latin1');
    expect(pdf).toContain('Alt GmbH');
    expect(pdf).not.toContain('Neu');
    // Our name at the top, not that of the software.
    expect(pdf).toContain('(Alt & Sohn) Tj');
    expect(pdf).not.toMatch(/\(0815\) Tj|BUSINESS SOFTWARE/);
    // Found under the name it was sent to, and under today's.
    expect(listOffers(db, { search: 'Alt GmbH' }).map((o) => o.id)).toEqual([sent]);
    expect(listOffers(db, { search: 'Neu GmbH' })).toHaveLength(2);
  });

  it('is not decided or withdrawn when the event naming the person cannot be written', () => {
    const db = openDb(':memory:');
    db.exec(CUSTOMER);
    const id = createDraft(db, OFFER, 'a');
    finalizeOffer(db, id, { sentDate: '2030-01-01', actor: 'a' });
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON offer_events BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => decideOffer(db, id, 'accepted', { actor: 'customer', today: '2030-01-02' })).toThrow('disk full');
    expect(() => withdrawOffer(db, id, null, { actor: 'a', today: '2030-01-02' })).toThrow('disk full');
    expect(db.prepare('SELECT status FROM offers WHERE id = ?').pluck().get(id)).toBe('sent');
  });

  it('from before: takes the customer as they stand, and is valid again where its revision was never sent', () => {
    withDatabase((path) => {
      const old = openDb(path);
      old.exec(`
        ALTER TABLE offers DROP COLUMN recipient; ALTER TABLE offers DROP COLUMN sender; ALTER TABLE offers DROP COLUMN language;
        ${CUSTOMER};
        INSERT INTO offers (id, number, customer_id, title, status, valid_until, sent_at, supersedes_id, created_at) VALUES
          (1, 'OFF-1', 1, 'draft deleted', 'superseded', '2030-01-31', 'x', NULL, 'x'),
          (2, 'OFF-2', 1, 'draft open', 'superseded', '2030-01-31', 'x', NULL, 'x'),
          (3, NULL, 1, 'the draft', 'draft', NULL, NULL, 2, 'x'),
          (4, 'OFF-4', 1, 'replaced', 'superseded', '2030-01-31', 'x', NULL, 'x'),
          (5, 'OFF-5', 1, 'the new one', 'accepted', '2030-01-31', 'x', 4, 'x');
      `);
      old.close();
      const db = openDb(path);
      expect(db.prepare('SELECT status FROM offers ORDER BY id').pluck().all()).toEqual(['sent', 'sent', 'draft', 'superseded', 'accepted']);
      expect(db.prepare('SELECT offer_id FROM offer_events ORDER BY offer_id').pluck().all()).toEqual([1, 2]);
      // Every offer sent before the language was kept was an English one.
      expect([1, 3, 5].map((id) => languageOf(db, id))).toEqual(['en', null, 'en']);
      db.exec("UPDATE customers SET name = 'Neu GmbH'");
      expect(offerDetail(db, 1).customer_name).toBe('Alt GmbH');
      expect(offerDetail(db, 3).customer_name).toBe('Neu GmbH');
      db.close();
    });
  });
});
