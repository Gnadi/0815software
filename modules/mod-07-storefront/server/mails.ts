import type Database from 'better-sqlite3';
import { fmtEur } from '../shared/money.js';
import type { ShopSettings, Withdrawal } from '../shared/types.js';
import type { PlatformHooks } from './platform.js';
import { isLink } from './shop-settings.js';
import { guestOrder, nowIso } from './store.js';
import { day, t } from './language.js';
import { withdrawal } from './withdrawals.js';
import { fmtRate } from '../shared/vat.js';

/**
 * The two mails a shop owes: that the order arrived (§ 312i Abs. 1 Nr. 3 BGB,
 * § 10 ECG; for a consumer with the contract's content, § 312f Abs. 2 BGB),
 * and the receipt for a withdrawal (§ 356a Abs. 4 BGB). Both through PS-03,
 * which queues and retries them.
 *
 * What was handed over is a row in `mails_sent`, written after PS-03 took it:
 * with PS-03 away the mail stays due and the next tick sends it. The same key
 * twice is one mail at PS-03, so a crash between the two sends nothing twice.
 *
 * Both are in the company's language (DEFAULT_LANGUAGE), as the seller's own
 * texts in them are: a mail may be written days after the order, and which
 * language the buyer read the shop in is not kept.
 */

/** PS-03 takes 20,000 characters; a longer text is named by its address instead. */
const MAX_BODY = 19_000;
/** After that long a confirmation would confuse more than it confirms. */
const DUE_MS = 3 * 86_400_000;
/**
 * Anybody can write any address into the withdrawal form, so it must not
 * become a way to fill a stranger's inbox. Further declarations of that day
 * are recorded like the rest; their receipt is on the page.
 */
const RECEIPTS_PER_ADDRESS_AND_DAY = 3;

export interface MailContext {
  platform: PlatformHooks;
  publicBaseUrl: string;
  /** The guest's own status page. */
  orderUrl: (ref: string) => string;
}

function sellerLines(s: ShopSettings): string {
  return [s.seller_name, s.seller_address, s.seller_email, s.seller_phone, s.seller_vat_id && t('VAT ID {vat_id}', { vat_id: s.seller_vat_id }), s.seller_register, s.seller_more].filter(Boolean).join('\n');
}

export function orderMail(db: Database.Database, orderId: number, ctx: Pick<MailContext, 'publicBaseUrl' | 'orderUrl'>): { to: string; subject: string; body: string } {
  const row = db.prepare('SELECT email, address, company, vat_id, buyer, settings_id FROM orders WHERE id = ?').get(orderId) as {
    email: string;
    address: string;
    company: string | null;
    vat_id: string | null;
    buyer: string | null;
    settings_id: number | null;
  };
  const order = guestOrder(db, orderId);
  const stored = db.prepare('SELECT data FROM shop_settings WHERE id = ?').get(row.settings_id) as { data: string } | undefined;
  const s = stored ? (JSON.parse(stored.data) as ShopSettings) : null;
  const parts = [
    t('Hello {name},', { name: order.customer_name }),
    t('we have received your order {ref} of {time} UTC.', { ref: order.ref, time: `${day(order.created_at)} ${order.created_at.slice(11, 16)}` }),
    order.lines
      .map((l) => t('{quantity} × {name} ({sku}) — {price} each, {total}', { quantity: l.quantity, name: l.name, sku: l.sku, price: fmtEur(l.unit_price_cents), total: fmtEur(l.line_gross_cents) }))
      .join('\n'),
    [
      ...(order.totals.shipping_cents > 0 ? [t('Shipping {amount}', { amount: fmtEur(order.totals.shipping_cents) })] : []),
      t('Net {amount}', { amount: fmtEur(order.totals.net_cents) }),
      ...order.totals.by_rate.map((r) => t('VAT {rate} % {amount}', { rate: fmtRate(r.rate), amount: fmtEur(r.vat_cents) })),
      t('Total {amount}', { amount: fmtEur(order.totals.gross_cents) }),
    ].join('\n'),
    `${t('Goes to:')}\n${[row.company, order.customer_name, row.address, row.vat_id && t('VAT ID {vat_id}', { vat_id: row.vat_id })].filter(Boolean).join('\n')}`,
    t('Status and payment: {link}', { link: ctx.orderUrl(order.ref) }),
  ];
  if (s) {
    const texts: [string, string, string][] = [
      [t('Shipping and delivery'), s.shipping_note, ''],
      ...(row.buyer === 'consumer' ? ([[t('Right of withdrawal'), s.withdrawal, 'withdrawal']] as [string, string, string][]) : []),
      [t('Terms'), s.terms, 'terms'],
    ];
    const seller = s.seller_name ? sellerLines(s) : '';
    const closing = [
      ...(row.buyer === 'consumer' ? [t('To withdraw from the contract: {link}', { link: `${ctx.publicBaseUrl}/withdraw` })] : []),
      ...(seller ? [`${t('Seller:')}\n${seller}`] : []),
    ];
    let room = MAX_BODY - [...parts, ...closing].join('\n\n').length;
    for (const [title, text, page] of texts) {
      if (text === '') continue;
      let part = `${title}${isLink(text) ? ': ' : '\n'}${text}`;
      if (part.length + 2 > room) part = `${title}: ${ctx.publicBaseUrl}/legal/${page || 'shipping'}`;
      room -= part.length + 2;
      parts.push(part);
    }
    parts.push(...closing);
  }
  return { to: row.email, subject: t('We received your order {ref}', { ref: order.ref }), body: parts.join('\n\n') };
}

export function withdrawalMail(w: Withdrawal, seller: string): { to: string; subject: string; body: string } {
  return {
    to: w.email,
    subject: t('We received your withdrawal'),
    body: [
      t('Hello {name},', { name: w.name }),
      t('we received your withdrawal on {date} at {time} UTC. This is what you declared:', { date: day(w.received_at), time: w.received_at.slice(11, 19) }),
      [
        t('Name: {name}', { name: w.name }),
        t('Order: {ref}', { ref: w.order_ref }),
        t('Withdrawn: {items}', { items: w.scope || t('the whole order') }),
        t('Receipt to: {email}', { email: w.email }),
      ].join('\n'),
      ...(seller ? [seller] : []),
    ].join('\n\n'),
  };
}

/** Hand every mail still due to PS-03; what it does not take stays due. */
export async function sendDueMails(db: Database.Database, ctx: MailContext): Promise<number> {
  if (!ctx.platform.sendMail) return 0;
  const since = new Date(Date.now() - DUE_MS).toISOString();
  const due = db
    .prepare(
      // Orders without a buyer are from before the shop asked: they were never promised one.
      `SELECT 'order' AS kind, id FROM orders o WHERE buyer IS NOT NULL AND created_at > @since
         AND NOT EXISTS (SELECT 1 FROM mails_sent m WHERE m.kind = 'order' AND m.row_id = o.id)
       UNION ALL
       SELECT 'withdrawal', id FROM withdrawals w WHERE received_at > @since
         AND NOT EXISTS (SELECT 1 FROM mails_sent m WHERE m.kind = 'withdrawal' AND m.row_id = w.id)
         AND (SELECT COUNT(*) FROM withdrawals e WHERE e.id < w.id AND e.email = w.email COLLATE NOCASE
                AND substr(e.received_at, 1, 10) = substr(w.received_at, 1, 10)) < @cap
       LIMIT 100`,
    )
    .all({ since, cap: RECEIPTS_PER_ADDRESS_AND_DAY }) as { kind: 'order' | 'withdrawal'; id: number }[];
  let sent = 0;
  for (const { kind, id } of due) {
    const latest = db.prepare('SELECT data FROM shop_settings ORDER BY id DESC LIMIT 1').get() as { data: string } | undefined;
    const mail = kind === 'order' ? orderMail(db, id, ctx) : withdrawalMail(withdrawal(db, id), latest ? sellerLines(JSON.parse(latest.data) as ShopSettings) : '');
    try {
      await ctx.platform.sendMail({ ...mail, idempotencyKey: `mod-07:${kind}:${id}` });
    } catch (err) {
      console.warn(`[mod-07] the mail for ${kind} ${id} could not be handed to PS-03:`, (err as Error).message);
      continue;
    }
    db.prepare('INSERT OR IGNORE INTO mails_sent (kind, row_id, at) VALUES (?, ?, ?)').run(kind, id, nowIso());
    sent += 1;
  }
  return sent;
}

/** Every minute, one run at a time. */
export function startMailer(db: Database.Database, ctx: MailContext, everyMs = 60_000): () => void {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void sendDueMails(db, ctx)
      .catch((err: unknown) => console.warn('[mod-07] sending the due mails failed:', err))
      .finally(() => {
        running = false;
      });
  };
  run();
  const timer = setInterval(run, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
