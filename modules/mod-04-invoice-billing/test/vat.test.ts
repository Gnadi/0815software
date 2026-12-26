import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { bmdExport, bookingsFor, datevExport, readSettings, writeSettings } from '../server/accounting-export.js';
import { issueCreditNote } from '../server/credit-notes.js';
import { openDb } from '../server/db.js';
import { rewriteHistory } from './rewrite-history.js';
import { createDraft, DomainError, finalizeInvoice, invoiceDetail, listInvoices } from '../server/invoices.js';
import { importTransfer } from '../server/transfer-import.js';
import { renderCii } from '../shared/einvoice.js';
import { ebCategoryOf } from '../shared/ebinterface.js';
import { computeTotals } from '../shared/money.js';
import { TRANSFER_VERSION, transferTotals } from '../shared/transfer.js';
import { countryOfVatId, fmtRate, netOfGross, standardVatRate, VAT_RATES, vatOnNet, vatRatesFor } from '../shared/vat.js';
import { MATRIX } from './einvoice-matrix.js';

/**
 * Austria's 4.9 % on staple foods (§ 10 Abs. 1a UStG, BGBl. I Nr. 37/2026,
 * from 1 July 2026) — the first rate that is not a whole number, so everything
 * that stored, multiplied or printed a rate as one is held to it here.
 */

/** base × rate / 100, half up, from the rate's decimal digits — not the formula under test. */
const exactVat = (base: number, rate: number): number => {
  const [whole, fraction = ''] = String(rate).split('.');
  const hundredths = BigInt(whole! + fraction.padEnd(2, '0'));
  return Number((BigInt(base) * hundredths + 5_000n) / 10_000n);
};

const food = (over: Partial<Parameters<typeof createDraft>[1]> = {}) => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO customers (name, vat_id, created_at) VALUES ('Greißlerei Huber', 'ATU12345678', 'x')").run();
  const id = createDraft(db, {
    customerId: 1,
    paymentTermsDays: 14,
    note: null,
    lines: [
      { description: 'Mehl', quantity: 1, unitPriceCents: 500, vatRate: 4.9 },
      { description: 'Lieferung', quantity: 1, unitPriceCents: 1000, vatRate: 20 },
    ],
    ...over,
  });
  return { db, id };
};

describe('the rates', () => {
  it('are the ones of the seller country, and the standard rate is what a new line gets', () => {
    expect(vatRatesFor('AT')).toEqual([0, 4.9, 10, 13, 20]);
    expect(vatRatesFor('DE')).toEqual([0, 7, 19]);
    expect(vatRatesFor(null)).toEqual(VAT_RATES);
    expect([standardVatRate('AT'), standardVatRate('DE')]).toEqual([20, 19]);
    expect([countryOfVatId('atu 12345678'), countryOfVatId('DE123456789'), countryOfVatId(''), countryOfVatId(null)]).toEqual(['AT', 'DE', null, null]);
    expect([fmtRate(4.9), fmtRate(20)]).toEqual(['4,9', '20']);
  });

  it('round half up exactly, on every base up to 1000 € at every rate', () => {
    for (const rate of VAT_RATES) {
      for (let base = 0; base <= 100_000; base++) {
        const expected = exactVat(base, rate);
        if (vatOnNet(base, rate) !== expected) expect([base, rate, vatOnNet(base, rate)]).toEqual([base, rate, expected]);
      }
    }
    expect(vatOnNet(500, 4.9)).toBe(25); // 24.5 cents
  });

  it('take the net out of a gross price', () => {
    expect(netOfGross(1049, 4.9)).toBe(1000);
    expect(netOfGross(120, 20)).toBe(100);
    expect(netOfGross(999, 0)).toBe(999);
  });

  it('agree between the totals, the transfer contract and the list the database computes', () => {
    const { db, id } = food();
    const detail = invoiceDetail(db, id);
    expect(detail.vat_cents).toBe(225);
    expect(listInvoices(db).find((r) => r.id === id)).toMatchObject({ net_cents: 1500, gross_cents: 1725 });
    const lines = [{ quantity: 1, unit_price_cents: 500, vat_rate: 4.9 }];
    expect(computeTotals(lines, 'decimal').vat_cents).toBe(transferTotals([{ ...lines[0]!, description: 'x', discount_percent: 0, net_cents: 500 }]).vat_cents);
  });
});

describe('an invoice at 4.9 %', () => {
  it('is refused for a supply before 1 July 2026, whatever the invoice date', () => {
    const early = food({ deliveryDate: '2026-06-30' });
    expect(() => finalizeInvoice(early.db, early.id, '2026-07-05')).toThrow(DomainError);
    const undated = food();
    expect(() => finalizeInvoice(undated.db, undated.id, '2026-06-30')).toThrow(DomainError);
    const first = food({ deliveryDate: '2026-07-01' });
    expect(finalizeInvoice(first.db, first.id, '2026-07-05').number).toBe('INV-2026-0001');
  });

  it('states the rate as the e-invoice formats want it', () => {
    const xml = renderCii(MATRIX['s4_9-vat-de_vat']!, 'xrechnung');
    expect(xml).toContain('<ram:RateApplicablePercent>4.9</ram:RateApplicablePercent>');
    expect(ebCategoryOf(4.9, 'AT', null)).toBe('AA');
    expect(ebCategoryOf(20, 'AT', null)).toBe('S');
  });

  it('is booked under a key of its own, which the exports ask an account for', () => {
    const { db, id } = food();
    finalizeInvoice(db, id, '2026-08-03');
    const range = { from: '2026-08-01', to: '2026-08-31' };
    expect(bookingsFor(db, range).map((b) => [b.revenue_key, b.rate, b.vat_cents])).toEqual([
      ['S4_9', 4.9, 25],
      ['S20', 20, 200],
    ]);
    expect(() => bmdExport(db, range)).toThrow(DomainError);
    expect(() => datevExport(db, range)).toThrow(DomainError);

    const settings = readSettings(db);
    settings.bmd.revenue.S4_9 = { account: 4005, tax_code: '9' };
    writeSettings(db, settings);
    const rows = bmdExport(db, range).content.toString('latin1').trim().split('\r\n');
    expect(rows[1]).toContain(';4005;');
    expect(rows[1]).toContain(';4,9;9;5,25;-0,25;');
  });

  it('can be credited at that rate', () => {
    const { db, id } = food();
    finalizeInvoice(db, id, '2026-08-03');
    issueCreditNote(db, id, { reason: 'Bruch', issueDate: '2026-08-10', lines: [{ description: 'Mehl', quantity: 1, unitPriceCents: 500, vatRate: 4.9 }] } as never, 'ada');
    expect(db.prepare('SELECT vat_rate FROM credit_note_lines').all()).toEqual([{ vat_rate: 4.9 }]);
  });
});

it('a transfer at a rate that exists in neither country is refused, not failed', () => {
  const { db } = food();
  const lines = [{ description: 'x', quantity: 1, unit_price_cents: 100, discount_percent: 0, vat_rate: 21, net_cents: 100 }];
  const transfer = {
    transfer_version: TRANSFER_VERSION,
    origin: { kind: 'offer', module: 'mod-13-offers', reference: 'OFF-1', url: null },
    currency: 'EUR',
    customer: { party_id: null, name: 'X', contact_person: null, email: null, vat_id: null, address_lines: [] },
    issue_date: '2026-08-01',
    note: null,
    lines,
    totals: transferTotals(lines),
  };
  try {
    importTransfer(db, transfer);
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect(JSON.stringify((err as DomainError).details)).toContain('vat_rate');
  }
});

it('an existing database takes 4.9 % on invoices and credit notes, and keeps every column and row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mod04-vat-'));
  const file = join(dir, 'old.db');
  try {
    // Today's schema with the CHECKs of the release before.
    const fresh = openDb(':memory:');
    const before = (table: string) =>
      (fresh.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(table) as { sql: string }).sql.replace('NUMERIC NOT NULL CHECK (vat_rate IN (0, 4.9, 7', 'INTEGER NOT NULL CHECK (vat_rate IN (0, 7');
    const db = openDb(file);
    db.prepare("INSERT INTO customers (name, created_at) VALUES ('Alt GmbH', 'x')").run();
    const id = createDraft(db, { customerId: 1, paymentTermsDays: 14, note: null, lines: [{ description: 'Beratung', quantity: 2, unit: 'HUR', unitPriceCents: 500, vatRate: 20 }] });
    finalizeInvoice(db, id, '2026-03-01');
    issueCreditNote(db, id, { reason: 'x', issueDate: '2026-03-02', lines: [{ description: 'Beratung', quantity: 1, unit: 'HUR', unitPriceCents: 500, vatRate: 20 }] } as never, 'ada');
    db.close();
    const old = new Database(file);
    old.pragma('foreign_keys = OFF');
    for (const table of ['invoice_lines', 'credit_note_lines']) {
      const rows = old.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
      for (const v of old.prepare("SELECT name FROM sqlite_master WHERE type = 'view'").all() as { name: string }[]) old.exec(`DROP VIEW ${v.name}`);
      old.exec(`DROP TABLE ${table}`);
      old.exec(before(table));
      for (const row of rows) old.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
    }
    expect(() => old.prepare('UPDATE invoice_lines SET vat_rate = 4.9').run()).toThrow(/CHECK/);
    old.close();

    const upgraded = openDb(file);
    expect(upgraded.prepare('SELECT id, description, quantity, unit, vat_rate FROM invoice_lines').all()).toEqual([{ id: 1, description: 'Beratung', quantity: 2, unit: 'HUR', vat_rate: 20 }]);
    expect(upgraded.prepare('SELECT id, unit, vat_rate FROM credit_note_lines').all()).toEqual([{ id: 1, unit: 'HUR', vat_rate: 20 }]);
    rewriteHistory(upgraded, () => {
      for (const table of ['invoice_lines', 'credit_note_lines']) upgraded.prepare(`UPDATE ${table} SET vat_rate = 4.9`).run();
    });
    expect((upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_lines_invoice', 'idx_credit_note_lines_note')").all())).toHaveLength(2);
    upgraded.close();
    openDb(file).close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
