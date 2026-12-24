/**
 * Domain types shared between the Express API and the React client.
 * The single source of truth for movement types and purchase-order
 * statuses lives here so server and client can never disagree.
 */

/**
 * Ledger movement types. Quantities are stored SIGNED:
 *   receipt       +qty   goods arriving outside a PO (returns, found stock)
 *   transfer_out  -qty   one leg of an inter-warehouse transfer
 *   transfer_in   +qty   the other leg, always written in the same transaction
 *   adjustment    ±qty   stocktake correction — requires a note
 *   po_receipt    +qty   goods received against a purchase order line
 */
export const MOVEMENT_TYPES = [
  'receipt',
  'transfer_out',
  'transfer_in',
  'adjustment',
  'po_receipt',
  'goods_issue',
] as const;
export type MovementType = (typeof MOVEMENT_TYPES)[number];

/** `closed`: ended by a person because the rest will not come. */
export const PO_STATUSES = ['draft', 'ordered', 'partially_received', 'received', 'closed'] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export const UNITS = ['pcs', 'box', 'kg', 'm', 'l'] as const;
export type Unit = (typeof UNITS)[number];

export interface Warehouse {
  id: number;
  code: string;
  name: string;
}

export interface Product {
  id: number;
  sku: string;
  name: string;
  unit: Unit;
  reorder_point: number;
  /** GTIN (EAN-13/8, UPC-A, GTIN-14) with a valid check digit, or null. */
  barcode: string | null;
}

export interface Supplier {
  id: number;
  name: string;
  email: string | null;
}

/** Erasing the person a supplier is reached through (GDPR Art. 17): what goes, what stays until when. */
export interface ContactErasure {
  /** The master data that is filled in now, and goes. */
  fields: ('contact' | 'email' | 'notes')[];
  /** Documents whose free text goes. */
  erased: string[];
  /** Documents whose free text the law, or work under way, keeps; `until` null: not closed yet. */
  kept: { ref: string; until: string | null }[];
  /** What this module cannot reach, and what to do about it. */
  not_reached: string[];
}

export interface Movement {
  id: number;
  product_id: number;
  warehouse_id: number;
  type: MovementType;
  /** Signed quantity — negative for outbound movements. */
  quantity: number;
  reference: string | null;
  note: string | null;
  /** Who booked it; null on lines from before this was kept. */
  actor: string | null;
  created_at: string;
}

/** Movement joined with warehouse code for history views. */
export interface MovementRow extends Movement {
  warehouse_code: string;
}

/** One row of the stock overview: a product with per-warehouse levels. */
export interface StockRow {
  id: number;
  sku: string;
  name: string;
  unit: Unit;
  reorder_point: number;
  barcode: string | null;
  /** Level per warehouse id (only warehouses with movements appear). */
  levels: Record<number, number>;
  total: number;
  /** Still reserved for orders, over all warehouses — derived. */
  reserved: number;
  /** total − reserved; below zero when orders want more than is there. */
  available: number;
  low: boolean;
}

export interface PurchaseOrderLine {
  id: number;
  po_id: number;
  product_id: number;
  sku: string;
  product_name: string;
  unit: Unit;
  qty_ordered: number;
  qty_received: number;
}

export interface PurchaseOrder {
  id: number;
  po_number: string;
  supplier_id: number;
  supplier_name: string;
  status: PoStatus;
  created_at: string;
}

export interface PurchaseOrderDetail extends PurchaseOrder {
  lines: PurchaseOrderLine[];
  closed_at: string | null;
  closed_by: string | null;
  close_reason: string | null;
}

export interface FieldError {
  field: string;
  message: string;
}

/** Goods issued for another module's delivery (MOD-17 delivery notes). */
export interface GoodsIssue {
  id: number;
  source: string;
  reference: string;
  warehouse_code: string;
  actor: string;
  created_at: string;
  lines: { sku: string; product_id: number; quantity: number }[];
}

/** Stock promised to another module's order. `open` is derived: still reserved. */
export interface Reservation {
  id: number;
  source: string;
  /** The order it is for, e.g. "AB-2026-0001". */
  reference: string;
  sku: string;
  product_name: string;
  warehouse_code: string;
  /** What the order needs in total. */
  quantity: number;
  /** quantity − what goods issues for the order took; 0 once released. */
  open: number;
  actor: string;
  updated_at: string;
}

export interface ReservationOutcome {
  reservations: Reservation[];
  /** Products the warehouse cannot cover for this order right now. */
  short: { sku: string; open: number; available: number; missing: number }[];
}
