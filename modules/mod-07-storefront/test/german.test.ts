import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { speakAtHome } from '../server/language.js';
import { orderMail, withdrawalMail } from '../server/mails.js';
import { seed } from '../server/seed.js';
import { translatorFor } from '../shared/locales/index.js';
import type { Withdrawal } from '../shared/types.js';

/** What is particular to this module's German (docs/LANGUAGES.md): the mails to buyers, and the words the law fixes. */

const auth = { username: 'admin', password: 'pw', secret: 's', ttlHours: 12, secureCookie: false };
const ctx = { publicBaseUrl: 'https://shop.test', orderUrl: (ref: string) => `https://shop.test/order/${ref}` };

afterEach(() => speakAtHome('en'));

async function consumerOrder() {
  const db = openDb(':memory:');
  seed(db);
  const app = createApp({ db, auth });
  const admin = request.agent(app);
  await admin.post('/api/admin/login').send({ username: 'admin', password: 'pw' });
  await admin
    .put('/api/admin/settings')
    .send({ audience: 'everyone', seller_name: 'Muster GmbH', seller_address: 'Gasse 1', seller_email: 'shop@muster.test', seller_phone: '+43 1 0', seller_vat_id: 'ATU12345678', terms: 'Unsere Bedingungen.', privacy: 'Text', withdrawal: 'Belehrung.', shipping_note: 'Zwei Tage.', shipping_cents: 490 })
    .expect(200);
  const buyer = request.agent(app);
  const { id } = db.prepare(`SELECT id FROM products WHERE sku = 'CP-USBC2'`).get() as { id: number };
  await buyer.post('/api/shop/cart/items').send({ product_id: id, quantity: 2 }).expect(201);
  const { ref } = (await buyer.post('/api/shop/checkout').send({ buyer: 'consumer', name: 'Kim', email: 'kim@example.test', address: 'Weg 1' }).expect(201)).body as { ref: string };
  db.prepare(`UPDATE orders SET created_at = '2026-08-30T10:05:00Z' WHERE ref = ?`).run(ref);
  return { db, app, ref, id: (db.prepare('SELECT id FROM orders WHERE ref = ?').get(ref) as { id: number }).id };
}

const WITHDRAWAL = { name: 'Kim', email: 'kim@example.test', order_ref: 'ORD-1', scope: '', received_at: '2026-08-31T08:09:10Z' } as Withdrawal;

describe('the mails of a shop with DEFAULT_LANGUAGE=de', () => {
  it('confirm an order in German, with the headings a German shop uses', async () => {
    const { db, ref, id } = await consumerOrder();
    await speakAtHome('de');
    const { subject, body } = orderMail(db, id, ctx);
    expect(subject).toBe(`Ihre Bestellung ${ref} ist eingegangen`);
    for (const part of [
      'Guten Tag Kim,',
      `Ihre Bestellung ${ref} vom 30.08.2026 10:05 UTC`,
      '2 × USB-C Cable 2 m (CP-USBC2) – je 15,90 €, 31,80 €',
      'Versand 4,90 €',
      'MwSt. 20 % ',
      'Lieferadresse:\nKim\nWeg 1',
      'Versand und Lieferung\nZwei Tage.',
      'Widerrufsbelehrung\nBelehrung.',
      'AGB\nUnsere Bedingungen.',
      'Vertrag widerrufen: https://shop.test/withdraw',
      'Verkäufer:\nMuster GmbH',
      'USt-IdNr. ATU12345678',
    ]) {
      expect(body).toContain(part);
    }
    expect(body).not.toMatch(/\b(your|shipping|terms|seller|total|each)\b/i);
  });

  it('confirm a withdrawal in German', async () => {
    await speakAtHome('de');
    expect(withdrawalMail(WITHDRAWAL, '')).toEqual({
      to: 'kim@example.test',
      subject: 'Ihr Widerruf ist eingegangen',
      body: 'Guten Tag Kim,\n\nIhr Widerruf ist am 31.08.2026 um 08:09:10 UTC bei uns eingegangen. Das haben Sie erklärt:\n\nName: Kim\nBestellung: ORD-1\nWiderrufen: die ganze Bestellung\nEingangsbestätigung an: kim@example.test',
    });
  });

  it('are in English without the setting', async () => {
    const { db, ref, id } = await consumerOrder();
    const { body } = orderMail(db, id, ctx);
    expect(body.startsWith(`Hello Kim,\n\nwe have received your order ${ref} of 2026-08-30 10:05 UTC.\n\n2 × USB-C Cable 2 m (CP-USBC2) — 15,90 € each, 31,80 €\n\nShipping 4,90 €\nNet `)).toBe(true);
    expect(withdrawalMail(WITHDRAWAL, '').body).toBe('Hello Kim,\n\nwe received your withdrawal on 2026-08-31 at 08:09:10 UTC. This is what you declared:\n\nName: Kim\nOrder: ORD-1\nWithdrawn: the whole order\nReceipt to: kim@example.test');
  });
});

describe('the words of the law', () => {
  it('stand on the buttons themselves, past every catalogue', () => {
    // A key in a catalogue could be "improved"; the constants of shared/legal.ts cannot.
    for (const [file, name] of [['CheckoutView', 'ORDER_BUTTON'], ['WithdrawView', 'WITHDRAW_CONFIRM_BUTTON'], ['ShopApp', 'WITHDRAW_BUTTON'], ['OrderStatusView', 'WITHDRAW_BUTTON']]) {
      const code = readFileSync(join(import.meta.dirname, '..', 'src', 'components', `${file}.tsx`), 'utf8');
      expect(code, file).toMatch(new RegExp(`(?<!t\\()\\{?${name}\\}`));
      expect(code, file).not.toMatch(new RegExp(`\\bt\\(${name}`));
    }
  });

  it('name the pages as German readers look for them', async () => {
    const { t } = await translatorFor('de');
    expect(['Imprint', 'Terms', 'Privacy', 'Right of withdrawal'].map((title) => t(title))).toEqual(['Impressum', 'AGB', 'Datenschutz', 'Widerrufsbelehrung']);
    expect([t('incl. {rate}% VAT', { rate: 20 }), t('plus {cost} shipping', { cost: '4,90 €' })]).toEqual(['inkl. 20 % MwSt.', 'zzgl. 4,90 € Versandkosten']);
  });
});

describe('a status', () => {
  it('is a German word where it is read, and stays what it is where it is stored and sent', async () => {
    const { db, app, ref } = await consumerOrder();
    const admin = request.agent(app);
    await admin.post('/api/admin/login').send({ username: 'admin', password: 'pw' });
    const { id } = db.prepare(`SELECT id FROM orders WHERE status = 'shipped' LIMIT 1`).get() as { id: number };
    const refused = await admin.post(`/api/admin/orders/${id}/cancel`).expect(409);
    expect(refused.body.error).toMatch(/is shipped and can no longer be cancelled$/);
    expect((await translatorFor('de')).said(refused.body.error as string)).toMatch(/^Bestellung ORD-\S+ ist versandt und kann nicht mehr storniert werden$/);
    const orders = (await admin.get('/api/admin/orders?lang=de')).body.orders as { ref: string; status: string; payment_status: string }[];
    expect(orders.find((o) => o.ref === ref)).toMatchObject({ status: 'placed', payment_status: 'unpaid' });
  });
});
