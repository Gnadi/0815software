import type Database from 'better-sqlite3';
import { msg } from '../shared/i18n.js';
import type { DeliveryNote } from '../shared/types.js';
import { getDeliveryNote, getOrderStored, orderDetail, recordReservation, recordStock, recordStockReturn } from './orders.js';
import { PeerError, type PlatformHooks } from './platform.js';
import { readSettings } from './settings.js';

/**
 * The stock side of a delivery note: a goods issue in MOD-03 for every line
 * that carries an article number.
 *
 * A delivery note records goods that already left — so a booking that fails
 * (stock short in MOD-03, MOD-03 down) never undoes or refuses it. The
 * failure is recorded on the note with MOD-03's own reason and can be
 * retried; MOD-03 books each delivery note once (idempotent on its number),
 * so a retry after a lost answer issues nothing twice.
 *
 * Nothing happens — and nothing is recorded — when booking is switched off,
 * MOD-03 is not wired, or no delivered line has an article number (services).
 */
export async function bookStock(
  db: Database.Database,
  platform: PlatformHooks,
  noteId: number,
  actor: string,
  { force = false }: { force?: boolean } = {},
): Promise<DeliveryNote> {
  const note = getDeliveryNote(db, noteId);
  if (note.cancelled_at !== null) return returnStock(db, platform, noteId, actor);
  const settings = readSettings(db);
  if (note.stock_status === 'booked') return note;
  // A retry asked for by a person runs even with automatic booking off.
  if ((!settings.stock_booking && !force) || !platform.inventoryConfigured) return note;
  const lines = note.lines.filter((l) => l.sku !== null).map((l) => ({ sku: l.sku!, quantity: l.quantity }));
  if (lines.length === 0) return note;
  if (!settings.stock_warehouse) {
    return recordStock(db, noteId, { status: 'failed', warehouse: null, error: 'No warehouse is set in Settings' }, actor);
  }
  try {
    await platform.issueGoods({ orderReference: note.order_number, reference: note.number, warehouseCode: settings.stock_warehouse, actor, lines });
    const booked = recordStock(db, noteId, { status: 'booked', warehouse: settings.stock_warehouse }, actor);
    // Cancelled while MOD-03 was answering: there was nothing to take back yet.
    return booked.cancelled_at === null ? booked : await returnStock(db, platform, noteId, actor);
  } catch (err) {
    const error = err instanceof PeerError || err instanceof Error ? err.message : String(err);
    return recordStock(db, noteId, { status: 'failed', warehouse: settings.stock_warehouse, error }, actor);
  }
}

/**
 * A cancelled note's goods go back to the shelf in MOD-03. Asked for a booking
 * that failed too: its answer may only have got lost. Recorded either way.
 */
export async function returnStock(db: Database.Database, platform: PlatformHooks, noteId: number, actor: string): Promise<DeliveryNote> {
  const note = getDeliveryNote(db, noteId);
  if (note.cancelled_at === null || note.stock_status === null || note.stock_returned_at !== null || !platform.inventoryConfigured) return note;
  try {
    return recordStockReturn(db, noteId, await platform.returnGoods({ reference: note.number, actor }), actor);
  } catch (err) {
    return recordStockReturn(db, noteId, { error: err instanceof Error ? err.message : String(err) }, actor);
  }
}

/** After a delivery note was cancelled: its goods back, and reserved for the order again. */
export async function settleCancelledDelivery(db: Database.Database, platform: PlatformHooks, noteId: number, actor: string): Promise<void> {
  const note = await returnStock(db, platform, noteId, actor);
  const order = getOrderStored(db, note.order_id);
  // Delivered in full, the order had given its reservation back.
  if (order.status !== 'cancelled') await reserveForOrder(db, platform, note.order_id, actor, { force: order.reservation_status !== null });
}

/**
 * Reserve an order's article lines in MOD-03 — when it is confirmed, and
 * again whenever its article numbers change or a delivery was written. MOD-03
 * holds the total each product needs for the order and derives what is still
 * reserved from the goods issues it booked. A delivery nobody asked it to book
 * is unknown to it, so its goods are left out of that total here; one whose
 * booking FAILED still counts — the shelf in MOD-03 shows goods that are gone,
 * and only the reservation keeps them from being promised again. An order
 * delivered in full with nothing left to book gives everything back.
 *
 * Like booking, it never refuses the order: a shortage is recorded as
 * `short` with what is missing, a failure as `failed`, and either can be
 * retried. Nothing is asked (or recorded) with reserving switched off,
 * MOD-03 not wired, or no article lines and no earlier reservation.
 */
export async function reserveForOrder(
  db: Database.Database,
  platform: PlatformHooks,
  orderId: number,
  actor: string,
  { force = false }: { force?: boolean } = {},
): Promise<void> {
  const settings = readSettings(db);
  if ((!settings.stock_reservation && !force) || !platform.inventoryConfigured) return;
  const order = orderDetail(db, orderId);
  if (order.status === 'cancelled') return releaseForOrder(db, platform, orderId, actor);
  const unasked = new Set(order.delivery_notes.filter((n) => n.stock_status === null && n.cancelled_at === null).map((n) => n.id));
  if (order.status === 'delivered' && !order.delivery_notes.some((n) => n.stock_status === 'failed' && n.cancelled_at === null)) {
    return releaseForOrder(db, platform, orderId, actor);
  }
  const bySku = new Map<string, number>();
  for (const line of order.lines) {
    if (!line.sku) continue;
    const needed = milliRound(line.quantity - deliveredOn(db, line.id, unasked));
    if (needed > 0) bySku.set(line.sku, milliRound((bySku.get(line.sku) ?? 0) + needed));
  }
  // Nothing to reserve and nothing reserved before: nothing to say.
  if (bySku.size === 0) return releaseForOrder(db, platform, orderId, actor);
  if (!settings.stock_warehouse) {
    recordReservation(db, orderId, 'failed', 'No warehouse is set in Settings', actor);
    return;
  }
  try {
    const { short } = await platform.reserveStock({
      reference: order.number,
      warehouseCode: settings.stock_warehouse,
      actor,
      lines: [...bySku].map(([sku, quantity]) => ({ sku, quantity })),
    });
    if (short.length > 0) {
      const missing = short.map((s) => `${s.missing} × ${s.sku}`).join(', ');
      recordReservation(db, orderId, 'short', msg(`missing ${missing} in ${settings.stock_warehouse}`), actor);
    } else {
      recordReservation(db, orderId, 'reserved', `in ${settings.stock_warehouse}`, actor);
    }
    // Cancelled while MOD-03 was answering: the cancellation had nothing to
    // give back yet, so it is given back here.
    if (getOrderStored(db, orderId).status === 'cancelled') await releaseForOrder(db, platform, orderId, actor);
  } catch (err) {
    recordReservation(db, orderId, 'failed', err instanceof PeerError || err instanceof Error ? err.message : String(err), actor);
  }
}

const milliRound = (n: number) => Math.round(n * 1000) / 1000;

/** What of an order line left on these delivery notes. */
function deliveredOn(db: Database.Database, lineId: number, noteIds: ReadonlySet<number>): number {
  const rows = db.prepare('SELECT delivery_note_id, quantity FROM delivery_note_lines WHERE order_line_id = ?').all(lineId) as { delivery_note_id: number; quantity: number }[];
  return rows.filter((r) => noteIds.has(r.delivery_note_id)).reduce((sum, r) => sum + r.quantity, 0);
}

/**
 * After a delivery (or a late booking of one): bring the reservation in line.
 * Only for an order that has one — reserving starts at confirmation.
 */
export async function settleReservation(db: Database.Database, platform: PlatformHooks, orderId: number, actor: string): Promise<void> {
  const status = getOrderStored(db, orderId).reservation_status;
  if (status === null || status === 'released') return;
  await reserveForOrder(db, platform, orderId, actor, { force: true });
}

/** How often a release MOD-03 did not take is tried again. */
const RELEASE_RETRY_MS = 5 * 60_000;

/**
 * Give back what cancelled orders still hold — MOD-03 was down when they were
 * cancelled. Quiet until it works: the failure is on the order already, and an
 * entry per attempt would bury its history. Under the name of who cancelled.
 */
export async function retryReleases(db: Database.Database, platform: PlatformHooks): Promise<number> {
  if (!platform.inventoryConfigured) return 0;
  const rows = db
    .prepare(
      `SELECT o.id, o.number, COALESCE((SELECT e.actor FROM order_events e WHERE e.order_id = o.id AND e.type = 'cancelled' ORDER BY e.id DESC LIMIT 1), o.created_by) AS actor
         FROM orders o WHERE o.status = 'cancelled' AND o.reservation_status IN ('reserved', 'short', 'failed') ORDER BY o.id LIMIT 100`,
    )
    .all() as { id: number; number: string; actor: string }[];
  let released = 0;
  for (const order of rows) {
    try {
      await platform.releaseStock({ reference: order.number, actor: order.actor });
    } catch {
      return released; // down for this one is down for all
    }
    recordReservation(db, order.id, 'released', null, order.actor);
    released += 1;
  }
  return released;
}

/** The same for the goods of cancelled delivery notes MOD-03 has not taken back. */
export async function retryReturns(db: Database.Database, platform: PlatformHooks): Promise<number> {
  if (!platform.inventoryConfigured) return 0;
  const rows = db
    .prepare(
      `SELECT id, number, cancelled_by AS actor FROM delivery_notes
        WHERE cancelled_at IS NOT NULL AND stock_status IS NOT NULL AND stock_returned_at IS NULL ORDER BY id LIMIT 100`,
    )
    .all() as { id: number; number: string; actor: string }[];
  let returned = 0;
  for (const note of rows) {
    try {
      recordStockReturn(db, note.id, await platform.returnGoods({ reference: note.number, actor: note.actor }), note.actor);
    } catch {
      return returned;
    }
    returned += 1;
  }
  return returned;
}

export function startReleaseRetry(db: Database.Database, platform: PlatformHooks): void {
  const run = () => void retryReleases(db, platform).then(() => retryReturns(db, platform)).catch((err) => console.warn('[mod-17] releasing stock failed:', err));
  run();
  setInterval(run, RELEASE_RETRY_MS).unref();
}

/** Give an order's reservation back — cancelled, or delivered in full. Best-effort, recorded either way. */
export async function releaseForOrder(db: Database.Database, platform: PlatformHooks, orderId: number, actor: string): Promise<void> {
  const order = getOrderStored(db, orderId);
  if (order.reservation_status !== 'reserved' && order.reservation_status !== 'short' && order.reservation_status !== 'failed') return;
  if (!platform.inventoryConfigured) return;
  try {
    await platform.releaseStock({ reference: order.number, actor });
    recordReservation(db, orderId, 'released', null, actor);
  } catch (err) {
    recordReservation(db, orderId, 'failed', `release: ${err instanceof Error ? err.message : String(err)}`, actor);
  }
}
