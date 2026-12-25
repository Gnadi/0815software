import type Database from 'better-sqlite3';
import { AUDIENCES, SHOP_SETTINGS_DEFAULT, type FieldError, type ShopSettings } from '../shared/types.js';
import { DomainError, nowIso } from './store.js';

/**
 * Who runs this shop, whom it sells to, and the texts it owes them.
 *
 * Every save is a new row: `orders.settings_id` names the one an order was
 * placed under, so which terms applied to it stays answerable after the next
 * change.
 */

/** What a shop has to say, by who may order. Business buyers can agree on less; consumers cannot. */
const NEEDED_ALWAYS = ['seller_name', 'seller_address', 'seller_email', 'terms', 'privacy'] as const;
const NEEDED_FOR_CONSUMERS = ['seller_phone', 'withdrawal', 'shipping_note'] as const;

const LINE_FIELDS = ['seller_name', 'seller_email', 'seller_phone', 'seller_vat_id', 'seller_register'] as const;
const TEXT_FIELDS = ['seller_address', 'seller_more', 'terms', 'privacy', 'withdrawal', 'shipping_note'] as const;

export interface StoredSettings {
  id: number | null;
  settings: ShopSettings;
  updated_at: string | null;
  updated_by: string | null;
}

export function currentSettings(db: Database.Database): StoredSettings {
  const row = db.prepare('SELECT id, data, at, actor FROM shop_settings ORDER BY id DESC LIMIT 1').get() as
    | { id: number; data: string; at: string; actor: string }
    | undefined;
  if (!row) return { id: null, settings: SHOP_SETTINGS_DEFAULT, updated_at: null, updated_by: null };
  // Over the defaults: a field added later is blank in an older row, not absent.
  return { id: row.id, settings: { ...SHOP_SETTINGS_DEFAULT, ...(JSON.parse(row.data) as Partial<ShopSettings>) }, updated_at: row.at, updated_by: row.actor };
}

/** The mandatory fields still blank, for whom this shop sells to. */
export function missingSettings(s: ShopSettings): (keyof ShopSettings)[] {
  const needed: (keyof ShopSettings)[] = s.audience === 'everyone' ? [...NEEDED_ALWAYS, ...NEEDED_FOR_CONSUMERS] : [...NEEDED_ALWAYS];
  return needed.filter((field) => s[field] === '');
}

/** A legal text may be a page elsewhere — then it is exactly one http(s) address. */
export const isLink = (text: string): boolean => /^https?:\/\/\S+$/.test(text) && URL.canParse(text);

export function saveSettings(db: Database.Database, input: Record<string, unknown>, actor: string): StoredSettings {
  const errors: FieldError[] = [];
  const next: ShopSettings = { ...currentSettings(db).settings };
  if (input.audience !== undefined) {
    if ((AUDIENCES as readonly unknown[]).includes(input.audience)) next.audience = input.audience as ShopSettings['audience'];
    else errors.push({ field: 'audience', message: `audience must be one of: ${AUDIENCES.join(', ')}` });
  }
  const take = (field: (typeof LINE_FIELDS)[number] | (typeof TEXT_FIELDS)[number], max: number, multiline: boolean): void => {
    const raw = input[field];
    if (raw === undefined) return;
    const value = typeof raw === 'string' ? raw.replace(/\r\n?/g, '\n').trim() : null;
    if (value === null || value.length > max || (!multiline && /[\u0000-\u001f\u007f]/.test(value))) {
      errors.push({ field, message: multiline ? `${field} must be text (max ${max} characters)` : `${field} must be one line (max ${max} characters)` });
    } else {
      next[field] = value;
    }
  };
  for (const field of LINE_FIELDS) take(field, 200, false);
  for (const field of TEXT_FIELDS) take(field, 100_000, true);
  // Whole cents, and never read from text: "4,90" is the page's business.
  const cents = (raw: unknown): raw is number => Number.isInteger(raw) && (raw as number) >= 0 && (raw as number) <= 100_000_000;
  if (input.shipping_cents !== undefined) {
    if (cents(input.shipping_cents)) next.shipping_cents = input.shipping_cents;
    else errors.push({ field: 'shipping_cents', message: 'shipping_cents must be a whole number of cents, 0 or more' });
  }
  if (input.free_shipping_from_cents !== undefined) {
    if (input.free_shipping_from_cents === null || cents(input.free_shipping_from_cents)) next.free_shipping_from_cents = input.free_shipping_from_cents;
    else errors.push({ field: 'free_shipping_from_cents', message: 'free_shipping_from_cents must be a whole number of cents, or null' });
  }
  if (next.seller_email !== '' && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(next.seller_email)) {
    errors.push({ field: 'seller_email', message: 'seller_email must look like an email address' });
  }
  // A shop that lets consumers order without telling them of their right to
  // withdraw gives them more than a year to do it (§ 356 Abs. 3 BGB, § 12
  // FAGG): it cannot be opened to them half filled in.
  if (next.audience === 'everyone') {
    for (const field of missingSettings(next)) errors.push({ field, message: `${field} is required before consumers may order` });
  }
  if (errors.length > 0) throw new DomainError(422, 'Validation failed', errors);
  db.prepare('INSERT INTO shop_settings (data, actor, at) VALUES (?, ?, ?)').run(JSON.stringify(next), actor, nowIso());
  return currentSettings(db);
}
