#!/usr/bin/env node
/**
 * Is every module usable on a phone? (docs/MOBILE-PLAN.md, section 5)
 *
 *   node deploy/mobile-check.mjs [mod-04-invoice-billing …] [--skip-build] [--shots <dir>]
 *
 * For each module: build it, start the production server on a scratch
 * database (the module seeds its demo data), sign in with the local
 * administrator, and visit every entry of its navigation at 360 × 740,
 * 390 × 844 and 1280 × 800, with every editor and dialog its "+ NEW", "ADD …"
 * buttons open. Each must pass:
 *
 *   M1  no horizontal scrolling of the page,
 *   M2  every visible control at least 44 px tall on a phone (24 px for a
 *       checkbox; a link inside running text is exempt — WCAG 2.5.8),
 *   M3  form fields with a 16 px font or larger on a phone (iOS zooms in
 *       on anything smaller and does not zoom out again),
 *   M4  a table shown as cards keeps every value on the screen,
 *   M5  the button that saves an editor or a dialog in reach without scrolling,
 *   M7  the navigation reachable without scrolling sideways.
 *
 * Exits non-zero when a view fails, and writes a screenshot of it. Needs
 * Playwright with Chromium (preinstalled in CI images and dev containers;
 * `.github/workflows/mobile.yml` installs it).
 */
import { mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LOGIN_PATH, playwright, ROOT, signIn, startModule } from './lib/ui.mjs';

const args = process.argv.slice(2);
const skipBuild = args.includes('--skip-build');
/** `--lang de`: the same screens in another language, whose words are longer. */
const langAt = args.indexOf('--lang');
const LANG = langAt >= 0 ? args[langAt + 1] : 'en';
const shotsAt = args.indexOf('--shots');
const SHOTS = resolve(shotsAt >= 0 ? args[shotsAt + 1] : join(ROOT, 'deploy', 'mobile-shots'));
const wanted = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--shots' && args[i - 1] !== '--lang');
const ALL = readdirSync(join(ROOT, 'modules')).filter((d) => /^mod-\d\d-/.test(d)).sort();
const MODULES = wanted.length > 0 ? wanted : ALL;

const VIEWPORTS = [
  { name: 'phone-360', width: 360, height: 740, phone: true },
  { name: 'phone-390', width: 390, height: 844, phone: true },
  { name: 'desktop', width: 1280, height: 800, phone: false },
];

/** Pages the public sees without signing in — a customer's phone counts too. */
const PUBLIC_PATHS = { 'mod-07-storefront': ['/'], 'mod-12-support-tickets': ['/'] };
/** Everything the checks look at, measured inside the page. */
function measure([phone, expected]) {
  // A phone browser zooms OUT when something is wider than the screen, and
  // then innerWidth is the zoomed-out width — so compare with the device's.
  const vw = expected;
  const doc = document.documentElement;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const name = (el) => {
    const cls = typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/).join('.')}` : '';
    return `${el.tagName.toLowerCase()}${cls}`;
  };
  // An element is only "too wide" if no ancestor of it scrolls on its own.
  const clipped = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (/(auto|scroll|hidden)/.test(s.overflowX)) return true;
    }
    return false;
  };
  const wide = [];
  const cut = [];
  if (doc.scrollWidth > vw + 1 || window.innerWidth > vw + 1) {
    for (const el of document.body.querySelectorAll('*')) {
      if (!visible(el) || clipped(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.right > vw + 1) wide.push(`${name(el)} (${Math.round(r.right)}px)`);
    }
  }
  // An open dialog scrolls in itself, so the page does not show that it is too wide.
  for (const dialog of document.querySelectorAll('dialog[open]')) {
    for (const box of [dialog, ...dialog.querySelectorAll('form, [class*="__card"]')]) {
      const over = box.scrollWidth - box.clientWidth;
      if (over > 1 && visible(box) && getComputedStyle(box).display !== 'inline') cut.push(`${name(box)} by ${over}px`);
    }
  }
  // A table laid out as cards must show every value on the screen — not
  // off to the right inside its own scrolling box, which M1 cannot see.
  const offCard = [];
  for (const cell of document.querySelectorAll('table.table--cards td')) {
    if (!visible(cell)) continue;
    const r = cell.getBoundingClientRect();
    if (r.right > vw + 1) offCard.push(`${cell.getAttribute('data-label') || 'cell'} (${Math.round(r.right)}px)`);
  }
  const small = [];
  const tiny = [];
  if (phone) {
    for (const el of document.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea, [role="button"]')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      // A link inside running text is exempt (WCAG 2.5.8, "inline").
      if (el.tagName === 'A' && getComputedStyle(el).display === 'inline') continue;
      const min = el.type === 'checkbox' || el.type === 'radio' ? 24 : 44;
      if (r.height < min - 0.5) small.push(`${name(el)} ${Math.round(r.height)}px`);
    }
    for (const el of document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), select, textarea')) {
      if (!visible(el)) continue;
      const size = parseFloat(getComputedStyle(el).fontSize);
      if (size < 16) tiny.push(`${name(el)} ${size}px`);
    }
  }
  // The button that saves, at the foot of an editor or a dialog.
  const away = [];
  if (phone) {
    for (const el of document.querySelectorAll('.editor__actions button[type="submit"], .modal__actions button[type="submit"], .form__actions button[type="submit"]')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!at || !(el === at || el.contains(at))) away.push(`"${el.textContent.trim()}" at ${Math.round(r.top)}px`);
    }
  }
  return {
    away,
    cut,
    overflow: Math.max(doc.scrollWidth, window.innerWidth) - vw,
    offCard: [...new Set(offCard)].slice(0, 5),
    offCardCount: offCard.length,
    wide: [...new Set(wide)].slice(0, 8),
    small: [...new Set(small)].slice(0, 8),
    smallCount: small.length,
    tiny: [...new Set(tiny)].slice(0, 5),
  };
}

/** Measure what is on the screen now; a failure leaves its screenshot. */
async function judge(page, id, vp, view, failures, editor = false) {
  const m = await page.evaluate(measure, [vp.phone, vp.width]);
  const problems = [];
  if (m.overflow > 1) problems.push(`M1 page scrolls sideways by ${m.overflow}px: ${m.wide.join(', ')}`);
  if (m.cut.length > 0) problems.push(`M1 a dialog scrolls sideways: ${m.cut.join(', ')}`);
  if (vp.phone && m.offCardCount > 0) problems.push(`M4 ${m.offCardCount} card value(s) off the screen: ${m.offCard.join(', ')}`);
  if (vp.phone && m.smallCount > 0) problems.push(`M2 ${m.smallCount} control(s) under 44px: ${m.small.join(', ')}`);
  if (vp.phone && m.tiny.length > 0) problems.push(`M3 fields under 16px: ${m.tiny.join(', ')}`);
  if (vp.phone && editor && m.away.length > 0) problems.push(`M5 out of reach without scrolling: ${m.away.join(', ')}`);
  if (problems.length === 0) return;
  mkdirSync(SHOTS, { recursive: true });
  const file = join(SHOTS, `${id}--${vp.name}--${view.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.png`);
  await page.screenshot({ path: file, fullPage: true });
  failures.push({ view, viewport: vp.name, problems, screenshot: file });
}

/** What opens an editor or a dialog: "+ NEW INVOICE", "EDIT", "ADD WIDGET", "NEUER AGENT". Buttons that send a form are not asked. */
const OPENERS = /^\s*(\+|(new|add|create|record|import|edit|change|book|switch|neue[rs]?|ändern|bearbeiten)(?=\s|$))|(anlegen|bearbeiten|ändern|hinzufügen|erfassen|erstellen|eintragen|wechseln|einschalten|ausschalten|buchen|importieren)\s*(…|→)?\s*$/i;

/**
 * Every editor and dialog this view opens, and the first record of its list.
 * They are where people type, and the navigation alone never shows them: the
 * invoice editor scrolled sideways while every view was "without a finding".
 */
async function judgeOpened(page, id, vp, label, failures, back) {
  const buttons = page.locator('button:not([type="submit"]):not(nav button)');
  const named = buttons.filter({ hasText: OPENERS });
  const names = [...new Set(await named.evaluateAll((els) => els.filter((e) => e.getClientRects().length > 0 && !e.disabled).map((e) => (e.textContent ?? '').trim())))];
  const targets = names.slice(0, 6).map((name) => [name, named.filter({ hasText: name }).first()]);
  const row = page.locator('button.linklike:not(nav button)').first();
  if (await row.isVisible().catch(() => false)) targets.push(['first record', row]);
  for (const [name, button] of targets) {
    if (!(await button.isVisible().catch(() => false))) continue;
    await button.click({ timeout: 5000 });
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await page.waitForTimeout(250);
    opened++;
    // A record's page may carry several small forms below each other; an editor is one.
    await judge(page, id, vp, `${label} › ${name}`, failures, button !== row);
    await back();
  }
}

let opened = 0;

async function checkModule(browser, id) {
  const server = await startModule(id, { skipBuild });
  const failures = [];
  try {
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.phone, isMobile: vp.phone, locale: LANG });
      const page = await context.newPage();
      page.on('dialog', (d) => void d.accept());
      for (const path of PUBLIC_PATHS[id] ?? []) {
        await page.goto(`${server.base}${path}`, { waitUntil: 'networkidle' });
        await judge(page, id, vp, `public ${path}`, failures);
      }
      await signIn(page, server.base, id);
      const navSel = '.sidebar__nav button, .sidebar__nav a, .ws__tabs button, nav button';
      const labels = await page.locator(navSel).evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()).filter(Boolean));
      const views = labels.length > 0 ? labels : ['(start)'];
      for (const label of [...new Set(views)].slice(0, 20)) {
        if (label !== '(start)') {
          const target = page.locator(navSel).filter({ hasText: label }).first();
          if ((await target.count()) === 0 || !(await target.isVisible())) continue;
          try {
            await target.click({ timeout: 5000 });
          } catch {
            // Something covers it, or it never settles: on a phone that is a
            // navigation entry nobody can reach.
            failures.push({ view: label, viewport: vp.name, problems: [`M7 "${label}" cannot be tapped — something covers it`], screenshot: null });
            continue;
          }
          await page.waitForLoadState('networkidle').catch(() => undefined);
          await page.waitForTimeout(250);
        }
        await judge(page, id, vp, label, failures);
        await judgeOpened(page, id, vp, label, failures, async () => {
          // Every view has an address; asking whether to drop what was typed is not this check's business.
          await page.goto(server.base + (LOGIN_PATH[id] ?? '/'), { waitUntil: 'networkidle' });
          if (label !== '(start)') await page.locator(navSel).filter({ hasText: label }).first().click({ timeout: 5000 });
          await page.waitForLoadState('networkidle').catch(() => undefined);
          await page.waitForTimeout(250);
        });
      }
      await context.close();
    }
  } finally {
    server.stop();
  }
  return failures;
}

const browser = await playwright.chromium.launch();
let failed = 0;
const report = {};
for (const id of MODULES) {
  opened = 0;
  try {
    const failures = await checkModule(browser, id);
    report[id] = failures;
    failed += failures.length;
    console.log(`${failures.length === 0 ? '✓' : '✗'} ${id}${failures.length ? ` — ${failures.length} view(s) fail` : ''} (${opened} editors and dialogs opened)`);
    for (const f of failures) console.log(`    ${f.viewport} · ${f.view}\n      ${f.problems.join('\n      ')}`);
  } catch (err) {
    failed++;
    console.log(`✗ ${id} — could not be checked: ${err.message.split('\n')[0]}`);
  }
}
await browser.close();
process.exit(failed > 0 ? 1 : 0);
