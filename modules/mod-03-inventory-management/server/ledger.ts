import type Database from 'better-sqlite3';
import type { MovementRow, StockRow, Warehouse } from '../shared/types.js';
import { reservedByProduct } from './reservations.js';

/** A LIKE pattern that matches the term literally — see the ESCAPE clauses below. */
function likeTerm(term: string): string {
  return `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

/** Error with an HTTP status and optional per-field details. */
export class DomainError extends Error {
  status: number;
  details: { field: string; message: string }[];

  constructor(status: number, message: string, details: { field: string; message: string }[] = []) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/** SQLite REAL sums accumulate float noise — normalise to 3 decimals. */
export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function requireRow<T>(row: T | undefined, what: string): T {
  if (row === undefined) throw new DomainError(404, `${what} not found`);
  return row;
}

export function getWarehouse(db: Database.Database, id: number): Warehouse {
  return requireRow(
    db.prepare('SELECT * FROM warehouses WHERE id = ?').get(id) as Warehouse | undefined,
    'Warehouse',
  );
}

export function getProduct(db: Database.Database, id: number): { id: number } {
  return requireRow(
    db.prepare('SELECT id FROM products WHERE id = ?').get(id) as { id: number } | undefined,
    'Product',
  );
}

/** Current level for one (product, warehouse) — the sum of its ledger. */
export function stockLevel(db: Database.Database, productId: number, warehouseId: number): number {
  const row = db
    .prepare(
      'SELECT COALESCE(SUM(quantity), 0) AS level FROM movements WHERE product_id = ? AND warehouse_id = ?',
    )
    .get(productId, warehouseId) as { level: number };
  return round3(row.level);
}

/** Per-warehouse levels for one product (warehouses without movements → 0). */
export function stockByWarehouse(
  db: Database.Database,
  productId: number,
): { warehouse_id: number; code: string; name: string; level: number }[] {
  const rows = db
    .prepare(
      `SELECT w.id AS warehouse_id, w.code, w.name, COALESCE(SUM(m.quantity), 0) AS level
       FROM warehouses w
       LEFT JOIN movements m ON m.warehouse_id = w.id AND m.product_id = ?
       GROUP BY w.id ORDER BY w.id`,
    )
    .all(productId) as { warehouse_id: number; code: string; name: string; level: number }[];
  return rows.map((r) => ({ ...r, level: round3(r.level) }));
}

type ProductHead = Omit<StockRow, 'levels' | 'total' | 'low' | 'reserved' | 'available'>;

/** Levels, reserved and available for these products — two grouped queries, whatever their number. */
function withLevels(db: Database.Database, products: ProductHead[], ids: number[] | null): StockRow[] {
  const inIds = ids === null ? '' : `WHERE product_id IN (${ids.map(() => '?').join(',') || 'NULL'})`;
  const sums = db
    .prepare(`SELECT product_id, warehouse_id, SUM(quantity) AS level FROM movements ${inIds} GROUP BY product_id, warehouse_id`)
    .all(...(ids ?? [])) as { product_id: number; warehouse_id: number; level: number }[];

  const byProduct = new Map<number, Record<number, number>>();
  for (const s of sums) {
    const levels = byProduct.get(s.product_id) ?? {};
    levels[s.warehouse_id] = round3(s.level);
    byProduct.set(s.product_id, levels);
  }

  const reserved = reservedByProduct(db, ids);
  return products.map((p): StockRow => {
    const levels = byProduct.get(p.id) ?? {};
    const total = round3(Object.values(levels).reduce((a, b) => a + b, 0));
    const held = reserved.get(p.id) ?? 0;
    return { ...p, levels, total, reserved: held, available: round3(total - held), low: total <= p.reorder_point };
  });
}

/**
 * Stock overview: one row per product with per-warehouse levels and total.
 * `low` means total ≤ reorder point. Every product — for the summary, the
 * inbox rule and the CSV export; the screen reads `stockOverviewPage`.
 */
export function stockOverview(
  db: Database.Database,
  opts: { search?: string; lowOnly?: boolean } = {},
): StockRow[] {
  const search = opts.search?.trim();
  const products = db
    .prepare(
      `SELECT id, sku, name, unit, reorder_point, barcode FROM products
       ${search ? 'WHERE sku LIKE ? ESCAPE \'\\\' OR name LIKE ? ESCAPE \'\\\'' : ''}
       ORDER BY sku`,
    )
    .all(...(search ? [likeTerm(search), likeTerm(search)] : [])) as ProductHead[];
  const rows = withLevels(db, products, null);
  return opts.lowOnly ? rows.filter((r) => r.low) : rows;
}

/**
 * One page of the stock overview. "Low" is derived from the ledger, so the
 * low-only filter is the same sum done in SQL — filtering after LIMIT would
 * leave short pages and a wrong total. ROUND(…, 3) is round3 of the total.
 */
export function stockOverviewPage(
  db: Database.Database,
  opts: { search?: string; lowOnly?: boolean },
  page: { limit: number; offset: number },
): { rows: StockRow[]; total: number } {
  const search = opts.search?.trim();
  const clauses: string[] = [];
  const params: string[] = [];
  if (search) {
    clauses.push(`(p.sku LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\')`);
    params.push(likeTerm(search), likeTerm(search));
  }
  if (opts.lowOnly) {
    clauses.push(
      'ROUND(COALESCE((SELECT SUM(m.quantity) FROM movements m WHERE m.product_id = p.id), 0), 3) <= p.reorder_point',
    );
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM products p ${where}`).get(...params) as { total: number };
  const products = db
    .prepare(
      `SELECT p.id, p.sku, p.name, p.unit, p.reorder_point, p.barcode FROM products p ${where}
       ORDER BY p.sku, p.id LIMIT ? OFFSET ?`,
    )
    .all(...params, page.limit, page.offset) as ProductHead[];
  return { rows: withLevels(db, products, products.map((p) => p.id)), total };
}

/** One page of a product's ledger, newest first. */
export function movementHistory(
  db: Database.Database,
  productId: number,
  page: { limit: number; offset: number },
): { movements: MovementRow[]; total: number } {
  const { total } = db.prepare('SELECT COUNT(*) AS total FROM movements WHERE product_id = ?').get(productId) as {
    total: number;
  };
  const movements = db
    .prepare(
      `SELECT m.*, w.code AS warehouse_code FROM movements m
       JOIN warehouses w ON w.id = m.warehouse_id
       WHERE m.product_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT ? OFFSET ?`,
    )
    .all(productId, page.limit, page.offset) as MovementRow[];
  return { movements, total };
}

export interface MovementInput {
  productId: number;
  warehouseId: number;
  quantity: number;
  reference?: string | null;
  note?: string | null;
  /** Who books it. */
  actor: string;
  createdAt?: string;
}

function insertMovement(
  db: Database.Database,
  type: string,
  input: MovementInput,
): number {
  const info = db
    .prepare(
      `INSERT INTO movements (product_id, warehouse_id, type, quantity, reference, note, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.productId,
      input.warehouseId,
      type,
      input.quantity,
      input.reference ?? null,
      input.note ?? null,
      input.actor,
      input.createdAt ?? nowIso(),
    );
  return Number(info.lastInsertRowid);
}

/** Goods in (outside a PO). Quantity must be positive. */
export function recordReceipt(db: Database.Database, input: MovementInput): number {
  getProduct(db, input.productId);
  getWarehouse(db, input.warehouseId);
  return insertMovement(db, 'receipt', input);
}

/**
 * Stocktake correction. Quantity may be negative but must not take the
 * level below zero, and a note explaining the correction is mandatory
 * (enforced again here, not just at the API edge).
 */
export function recordAdjustment(db: Database.Database, input: MovementInput): number {
  if (!input.note || input.note.trim() === '') {
    throw new DomainError(422, 'Validation failed', [
      { field: 'note', message: 'Adjustments require a note' },
    ]);
  }
  getProduct(db, input.productId);
  getWarehouse(db, input.warehouseId);
  return db.transaction(() => {
    if (input.quantity < 0) {
      const level = stockLevel(db, input.productId, input.warehouseId);
      if (level + input.quantity < 0) {
        throw new DomainError(422, 'Validation failed', [
          {
            field: 'quantity',
            message: `Adjustment would take stock below zero (current level ${level})`,
          },
        ]);
      }
    }
    return insertMovement(db, 'adjustment', input);
  })();
}

export interface TransferInput {
  productId: number;
  fromWarehouseId: number;
  toWarehouseId: number;
  quantity: number;
  reference?: string | null;
  note?: string | null;
  /** Who books it. */
  actor: string;
  createdAt?: string;
}

/**
 * Move stock between warehouses: one transfer_out (-qty) and one
 * transfer_in (+qty) appended in a single SQLite transaction, sharing a
 * reference. Total stock is conserved by construction; the transfer is
 * rejected if the source warehouse does not hold enough.
 */
export function transfer(
  db: Database.Database,
  input: TransferInput,
): { reference: string; outId: number; inId: number } {
  if (input.fromWarehouseId === input.toWarehouseId) {
    throw new DomainError(422, 'Validation failed', [
      { field: 'to_warehouse_id', message: 'Source and destination warehouse must differ' },
    ]);
  }
  getProduct(db, input.productId);
  getWarehouse(db, input.fromWarehouseId);
  getWarehouse(db, input.toWarehouseId);

  return db.transaction(() => {
    const available = stockLevel(db, input.productId, input.fromWarehouseId);
    if (available < input.quantity) {
      throw new DomainError(422, 'Validation failed', [
        {
          field: 'quantity',
          message: `Insufficient stock in source warehouse (available ${available})`,
        },
      ]);
    }
    const next = db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM movements').get() as {
      n: number;
    };
    const reference = input.reference?.trim() || `TRF-${String(next.n).padStart(4, '0')}`;
    const createdAt = input.createdAt ?? nowIso();
    const common = { reference, note: input.note, actor: input.actor, createdAt };
    const outId = insertMovement(db, 'transfer_out', {
      productId: input.productId,
      warehouseId: input.fromWarehouseId,
      quantity: -input.quantity,
      ...common,
    });
    const inId = insertMovement(db, 'transfer_in', {
      productId: input.productId,
      warehouseId: input.toWarehouseId,
      quantity: input.quantity,
      ...common,
    });
    return { reference, outId, inId };
  })();
}
