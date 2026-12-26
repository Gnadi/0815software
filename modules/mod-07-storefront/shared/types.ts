/**
 * Domain types shared between the Express API and the React client.
 * The single source of truth for order statuses and VAT rates lives
 * here so server and client can never disagree.
 */

import { msg } from './i18n.js';
import type { ShippingRate, Totals } from './money.js';

/**
 * Order lifecycle. Stored transitions are strictly forward, one step at
 * a time:
 *
 *   placed → confirmed → shipped → delivered
 *      │         │
 *      └─────────┴── cancel (restores stock) → cancelled
 *
 * Skipping a step (e.g. delivered before shipped) is a 422; cancelling
 * a shipped or delivered order is a 409 — the goods are gone.
 */
export const ORDER_STATUSES = ['placed', 'confirmed', 'shipped', 'delivered', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** The only allowed forward step per status (null = terminal). */
export const NEXT_STATUS: Record<OrderStatus, OrderStatus | null> = {
  placed: 'confirmed',
  confirmed: 'shipped',
  shipped: 'delivered',
  delivered: null,
  cancelled: null,
};

/** Derived from paid_at and the refunds — never a stored enum that could drift. */
export const PAYMENT_STATUSES = ['unpaid', 'paid', 'refunded'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** The statuses as words: a refusal names one ("Order … is shipped"), and the screen says it in the reader's language. */
export const STATUS_WORDS = [msg('placed'), msg('confirmed'), msg('shipped'), msg('delivered'), msg('cancelled'), msg('unpaid'), msg('paid'), msg('refunded')];
/** And the fields a refusal names ("company is required"). */
export const FIELD_WORDS = [msg('name'), msg('company'), msg('email'), msg('address'), msg('quantity'), msg('reference')];

export interface Category {
  id: number;
  name: string;
  position: number;
  created_at: string;
}

export interface Product {
  id: number;
  sku: string;
  name: string;
  description: string;
  /** Gross (VAT-inclusive) sticker price in integer cents. */
  unit_price_cents: number;
  vat_rate: number;
  stock: number;
  category_id: number;
  /** Optional accent color (hex) for the generated SVG placeholder mark. */
  accent: string | null;
  /** Archived products are hidden from the shop but keep old orders intact. */
  archived: 0 | 1;
  created_at: string;
}

/** Product as the public shop sees it (joined category, no archived flag). */
export interface ShopProduct extends Omit<Product, 'archived'> {
  category_name: string;
}

/** One cart line, joined with the LIVE product (prices are not snapshotted in carts). */
export interface CartLine {
  product_id: number;
  sku: string;
  name: string;
  quantity: number;
  unit_price_cents: number;
  vat_rate: number;
  accent: string | null;
  /** Live availability: current stock, 0 when the product was archived. */
  available: number;
  line_gross_cents: number;
}

export interface Cart {
  lines: CartLine[];
  totals: Totals;
  item_count: number;
}

/** SNAPSHOT of a product at checkout time — never re-reads the catalogue. */
export interface OrderLine {
  id: number;
  order_id: number;
  position: number;
  product_id: number;
  sku: string;
  name: string;
  quantity: number;
  unit_price_cents: number;
  vat_rate: number;
  line_gross_cents: number;
}

export interface OrderEvent {
  id: number;
  order_id: number;
  status: OrderStatus;
  at: string;
  note: string | null;
  /** The admin's username, or 'customer' for the guest's own checkout. */
  actor: string;
}

/**
 * Money given back, or a payment marked by mistake and taken off again.
 * `refund` gives back all that was left and ends the payment; `partial` leaves
 * the order paid; `returned` is a partial refund the bank sent back to us.
 */
export interface OrderRefund {
  id: number;
  kind: 'refund' | 'correction' | 'partial' | 'returned';
  /** The day the money went back (YYYY-MM-DD). */
  refunded_on: string;
  amount_cents: number;
  reference: string;
  actor: string;
  at: string;
  paid_at: string;
  paid_by: string | null;
}

/** An online payment as PS-08 knows it. */
export interface OrderPayment {
  public_id: string;
  amount_cents: number;
  status: string;
  started_at: string;
  checked_at: string;
  /** Why captured money could not mark the order paid. */
  problem: string | null;
  refund_by: string | null;
  /** Asked back, outcome not known yet. */
  refund_pending_cents: number;
  /** It is what marks the order paid. */
  booked: boolean;
}

/** 'business': only companies may order. 'everyone': consumers too, with all the law grants them. */
export const AUDIENCES = ['business', 'everyone'] as const;
export type Audience = (typeof AUDIENCES)[number];
export type Buyer = 'business' | 'consumer';

/** Public by nature: all of it stands on the shop's pages. Blank means not filled in. */
export interface ShopSettings extends ShippingRate {
  audience: Audience;
  seller_name: string;
  seller_address: string;
  seller_email: string;
  seller_phone: string;
  seller_vat_id: string;
  /** Company register number and court. */
  seller_register: string;
  /** Whatever else the imprint needs: management, authority, chamber. */
  seller_more: string;
  /** Each of these is a text, or the one http(s) address of a page that has it. */
  terms: string;
  privacy: string;
  withdrawal: string;
  /** Shipping costs, delivery area and time. */
  shipping_note: string;
}

export const SHOP_SETTINGS_DEFAULT: ShopSettings = {
  audience: 'business',
  seller_name: '',
  seller_address: '',
  seller_email: '',
  seller_phone: '',
  seller_vat_id: '',
  seller_register: '',
  seller_more: '',
  terms: '',
  privacy: '',
  withdrawal: '',
  shipping_note: '',
  shipping_cents: 0,
  free_shipping_from_cents: null,
};

export interface ShopConfig {
  online_payments: boolean;
  /** Whether order confirmations and withdrawal receipts go out by mail. */
  mail: boolean;
  settings: ShopSettings;
}

/** A consumer's declaration, as they made it. */
export interface Withdrawal {
  id: number;
  /** The order whose reference and email both match; null when a person has to find it. */
  order_id: number | null;
  matched_ref: string | null;
  order_ref: string;
  name: string;
  email: string;
  /** What is withdrawn from; blank means the whole order. */
  scope: string;
  received_at: string;
  handled_at: string | null;
  handled_by: string | null;
}

/** One row of the admin order list — money and payment status derived. */
export interface OrderRow {
  id: number;
  ref: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  customer_name: string;
  /** Who the buyer said they are; null for orders from before the shop asked. */
  buyer: Buyer | null;
  company: string | null;
  vat_id: string | null;
  email: string;
  item_count: number;
  net_cents: number;
  vat_cents: number;
  gross_cents: number;
  /** Contained in gross_cents. */
  shipping_cents: number;
  /** Given back of a payment that still stands; 0 once all of it is (payment_status). */
  refunded_cents: number;
  created_at: string;
}

export interface OrderDetail extends OrderRow {
  address: string;
  paid_at: string | null;
  /** Who said the money arrived: the admin's username, or 'customer' (PS-08). */
  paid_by: string | null;
  /** Paid through PS-08: giving it back is PS-08's doing, not a note here. */
  paid_online: boolean;
  refunds: OrderRefund[];
  withdrawals: Withdrawal[];
  cancelled_at: string | null;
  lines: OrderLine[];
  vat_breakdown: Totals['by_rate'];
  events: OrderEvent[];
}

/** What a guest sees via the signed lookup link — no admin-only fields. */
export interface GuestOrder {
  ref: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  refunded_cents: number;
  customer_name: string;
  buyer: Buyer | null;
  company: string | null;
  created_at: string;
  lines: Pick<OrderLine, 'sku' | 'name' | 'quantity' | 'unit_price_cents' | 'vat_rate' | 'line_gross_cents'>[];
  totals: Totals;
  events: Pick<OrderEvent, 'status' | 'at'>[];
}

export interface FieldError {
  field: string;
  message: string;
}

/** A cart/checkout line that cannot be fulfilled at current stock. */
export interface ShortageItem {
  product_id: number;
  sku: string;
  name: string;
  requested: number;
  available: number;
}
