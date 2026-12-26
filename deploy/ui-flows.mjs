#!/usr/bin/env node
/**
 * Does the button do what it says? The paths money takes, in a real browser:
 *
 *   node deploy/ui-flows.mjs [mod-04-invoice-billing …] [--skip-build]
 *
 * Every suite tests the server; the screens in front of it are type-checked
 * and measured (mobile-check.mjs), but nothing noticed a field that sends
 * 12,50 as 1250 euros or a button wired to the wrong record. Each flow here
 * types what a person types, presses what a person presses, and then asks the
 * module's API what was written. One or two per module that moves money — not
 * a second test suite. A module without a flow says so and passes.
 *
 * Exits non-zero when a flow fails. Needs Playwright with Chromium, as
 * mobile-check.mjs does; `.github/workflows/mobile.yml` runs both.
 */
import assert from 'node:assert/strict';
import { playwright, signIn, startModule } from './lib/ui.mjs';

const field = (scope, label) => scope.getByLabel(label).first();
const press = (scope, name) => scope.getByRole('button', { name }).first().click();

const FLOWS = {
  'mod-04-invoice-billing': {
    'a payment of 12,50 is booked as 1250 cents on the invoice it was typed at': async ({ page, open, api }) => {
      const { invoices } = await api('/api/invoices?status=sent');
      const invoice = invoices.find((i) => i.open_cents > 5000);
      await open(`#invoice?id=${invoice.id}`);
      await field(page, /^AMOUNT €/).fill('12,50');
      await press(page, /RECORD PAYMENT/);
      await page.getByText('12,50 €').first().waitFor();
      const after = await api(`/api/invoices/${invoice.id}`);
      assert.equal(after.payments.at(-1).amount_cents, 1250);
      assert.equal(after.open_cents, invoice.open_cents - 1250);
    },

    'a draft of 2,5 at 1.234,56 is saved with those numbers, and says the same total as the server': async ({ page, open, api }) => {
      await open('#invoices');
      await press(page, /NEW DRAFT/);
      await field(page, /DESCRIPTION/).fill('Beratung');
      await field(page, /^QTY/).fill('2,5');
      await field(page, /^UNIT PRICE/).fill('1.234,56');
      const shown = await page.locator('.totals__row--gross .table__num').innerText();
      const [answer] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/invoices')),
        press(page, /CREATE DRAFT/),
      ]);
      const saved = await api(`/api/invoices/${(await answer.json()).id}`);
      assert.deepEqual(
        saved.lines.map((l) => [l.description, l.quantity, l.unit_price_cents]),
        [['Beratung', 2.5, 123_456]],
      );
      assert.equal(Number(shown.replace(/[^\d]/g, '')), saved.gross_cents);
    },

    'a payment run pays the bills that were ticked, and only those': async ({ page, open, api }) => {
      const { bills } = await api('/api/bills?status=open');
      const [paid, left] = bills;
      assert.ok(paid && left, 'the demo data has two open bills');
      await open('#bills');
      await field(page, `Pay ${paid.reference}`).check();
      const [answer] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/api/payment-runs')),
        press(page, /CREATE PAYMENT FILE/),
      ]);
      assert.equal(answer.status(), 201, await answer.text());
      const after = (await api('/api/bills')).bills;
      const of = (bill) => after.find((b) => b.id === bill.id);
      assert.notEqual(of(paid).status, 'open');
      assert.equal(of(left).status, 'open');
      const { runs } = await api('/api/payment-runs');
      assert.equal(runs.length, 1);
      assert.equal(runs[0].total_cents, paid.amount_cents);
    },
  },

  'mod-11-time-tracking': {
    'approving an expense claim approves the one that is open on the screen': async ({ page, open, api }) => {
      const { claims } = await api('/api/expenses/claims?status=submitted');
      const claim = claims[0];
      assert.ok(claim, 'the demo data has a submitted claim');
      await open('#expenses');
      await press(page, new RegExp(claim.number));
      await press(page, /^APPROVE$/);
      await page.getByRole('button', { name: /^APPROVE$/ }).waitFor({ state: 'detached' });
      const after = await api(`/api/expenses/claims/${claim.id}`);
      assert.equal(after.claim.status, 'approved');
      assert.equal(after.events.at(-1).actor, 'admin');
    },
  },

  'mod-06-procurement-tracker': {
    'approving a purchase order signs its next tier, in the name of who pressed it': async ({ page, open, api }) => {
      const { pos } = await api('/api/pos?status=submitted');
      const po = pos[0];
      assert.ok(po, 'the demo data has a submitted order');
      const before = await api(`/api/pos/${po.id}`);
      await open(`#po?id=${po.id}`);
      const [answer] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/api/pos/${po.id}/`)),
        press(page, /APPROVE TIER/),
      ]);
      assert.ok(answer.ok(), await answer.text());
      const after = await api(`/api/pos/${po.id}`);
      assert.notEqual(after.next_tier, before.next_tier);
      assert.equal(after.total_cents, before.total_cents);
    },
  },
};

/** What a module needs before its money moves: a payer's account of its own. */
const ENV = { 'mod-04-invoice-billing': { SELLER_IBAN: 'AT611904300234573201', SELLER_BIC: '', SELLER_NAME: 'Beispiel GmbH' } };

const args = process.argv.slice(2);
const wanted = args.filter((a) => !a.startsWith('--'));
const browser = await playwright.chromium.launch();
let failed = 0;
for (const id of wanted.length > 0 ? wanted : Object.keys(FLOWS)) {
  if (!FLOWS[id]) {
    console.log(`– ${id} has no flow`);
    continue;
  }
  const server = await startModule(id, { skipBuild: args.includes('--skip-build'), env: ENV[id] });
  try {
    for (const [name, flow] of Object.entries(FLOWS[id])) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'de-AT', timezoneId: 'Europe/Vienna' });
      context.setDefaultTimeout(10_000);
      // The flows find fields by their English names; an Austrian browser would get the German screens.
      await context.addInitScript(() => window.localStorage.setItem('language', 'en'));
      const page = await context.newPage();
      page.on('dialog', (d) => void d.accept());
      const api = async (path) => {
        const res = await context.request.get(server.base + path);
        assert.ok(res.ok(), `${path} answered ${res.status()}`);
        return res.json();
      };
      const open = async (hash) => {
        await page.goto(`${server.base}/${hash}`);
        await page.reload({ waitUntil: 'networkidle' });
      };
      try {
        await signIn(page, server.base, id);
        await flow({ page, open, api });
        console.log(`✓ ${id} · ${name}`);
      } catch (err) {
        failed++;
        console.log(`✗ ${id} · ${name}\n    ${String(err.message).split('\n').slice(0, 6).join('\n    ')}`);
      }
      await context.close();
    }
  } finally {
    server.stop();
  }
}
await browser.close();
process.exit(failed > 0 ? 1 : 0);
