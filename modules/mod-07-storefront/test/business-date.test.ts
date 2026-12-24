import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_BUSINESS_TIMEZONE, setBusinessTimeZone } from '../server/business-date.js';
import { configFromEnv } from '../server/config.js';
import { openDb } from '../server/db.js';
import { seed } from '../server/seed.js';
import { addCartItem, checkout, createCart, markPaid, undoPayment } from '../server/store.js';

/** Days are the office's, not UTC's: 23:30Z on New Year's Eve is next year in Vienna. */
describe('the business date', () => {
  afterEach(() => setBusinessTimeZone(DEFAULT_BUSINESS_TIMEZONE));

  it('numbers an order and dates its refund by it', () => {
    setBusinessTimeZone('Europe/Vienna');
    const db = openDb(':memory:');
    seed(db);
    const cart = createCart(db);
    addCartItem(db, cart, (db.prepare("SELECT id FROM products WHERE sku = 'CP-USBC2'").get() as { id: number }).id, 1);
    const { orderId, ref } = checkout(db, cart, { customerName: 'Kim', email: 'kim@example.test', address: 'Weg 1', placedAt: '2026-12-31T23:30:00Z' });
    expect(ref).toMatch(/^ORD-2027-/);
    markPaid(db, orderId, 'admin', { at: '2026-12-31T23:35:00Z' });
    const back = (date: string) => () => undoPayment(db, orderId, { kind: 'refund', date, reference: 'R1', actor: 'admin', at: '2026-12-31T23:40:00Z' });
    expect(back('2026-12-31')).toThrow('Validation failed');
    expect(back('2027-02-30')).toThrow('Validation failed');
    expect(back('2027-01-01')).not.toThrow();
  });

  it('comes from BUSINESS_TIMEZONE, and a zone Intl does not know stops the start', () => {
    expect(configFromEnv({}).businessTimeZone).toBe('Europe/Berlin');
    expect(() => configFromEnv({ BUSINESS_TIMEZONE: 'Europe/Berlinn' })).toThrow(/^BUSINESS_TIMEZONE: /);
  });
});
