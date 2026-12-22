import { Router } from 'express';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { Store } from './db.js';
import { isCalendarDate, officeToday } from './businessDate.js';

/**
 * «رقم التشغيلة والصلاحية».
 *
 * A shelf can hold two deliveries of the same product that expire months apart, so the batch belongs
 * to the receipt, not to the catalogue item. This module records a lot when goods come in, reports
 * which lots are near or past their date, and — importantly — does not pretend to know which lot a
 * sale took when nobody said. A sale that is not tied to a lot is reported as «بدون تشغيلة» rather
 * than being assigned to the oldest lot, because a recall needs the truth, not a guess.
 *
 * Dates are the operator's local calendar dates (`YYYY-MM-DD`), the same day boundary the rest of
 * the office uses. Nothing here uses the server's own midnight, which would shift the day by two
 * hours in Cairo.
 */

const id = z.uuid();
// The regex alone accepted `2026-02-30`, which Date.parse silently rolls to March 2nd — an expiry
// a month short became a real date a month late, and the alert fired on the wrong day.
const dateText = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'التاريخ لازم يكون بصيغة سنة-شهر-يوم.')
  .refine(isCalendarDate, 'التاريخ غير موجود في التقويم.');

const receiveBody = z.object({
  id,
  warehouseId: z.string().trim().min(1).max(64),
  productId: z.string().trim().min(1).max(64),
  batch: z.string().trim().min(1).max(80),
  /** Null is a real answer: not every delivery carries an expiry date. */
  expiresOn: dateText.nullish(),
  qty: z.number().finite().positive().max(1_000_000_000),
}).strict();

const milli = (value: number) => Math.round(value * 1000);

/** Whole days from today (local) to the expiry date; negative is already expired. */
function daysLeft(expiresOn: string | null, today: string): number | null {
  if (!expiresOn) return null;
  const start = Date.parse(`${today}T00:00:00Z`);
  const end = Date.parse(`${expiresOn}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.round((end - start) / 86_400_000);
}

/** Today as the office's own calendar date, not the server's midnight. */
/** `YYYY-MM-DD` moved by whole days. Date-only arithmetic, so no timezone can shift the result. */
function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const moved = new Date(Date.UTC(year, month - 1, day + days));
  return moved.toISOString().slice(0, 10);
}

export function lotsFor(store: Store, warehouseId: string, productId: string): Array<{ id: string; batch: string; expiresOn: string | null; left: number }> {
  return store.all(`SELECT l.id,l.batch,l.expires_on AS expiresOn,
      l.milli_qty - COALESCE((SELECT SUM(t.milli_qty) FROM stock_lot_takes_v1 t WHERE t.lot_id=l.id),0) AS left
    FROM stock_lots_v1 l WHERE l.warehouse_id=? AND l.product_id=?
    ORDER BY (l.expires_on IS NULL), l.expires_on, l.created_at`, warehouseId, productId)
    .map((row: any) => ({ id: String(row.id), batch: String(row.batch), expiresOn: row.expiresOn === null ? null : String(row.expiresOn), left: Number(row.left) }))
    .filter(lot => lot.left > 0);
}

/**
 * Take `milli` from one lot. Returns false when the lot cannot cover it, so a caller can refuse the
 * invoice instead of writing a take that does not exist on the shelf.
 *
 * `saleId` is whatever owns the take: an invoice id, a transfer's key, or a stocktake's reason. The
 * column is named for the first caller, not for the only one.
 */
export function takeFromLot(store: Store, saleId: string, lotId: string, milliQty: number, now = Date.now()): boolean {
  const lot = store.get(`SELECT l.milli_qty - COALESCE((SELECT SUM(t.milli_qty) FROM stock_lot_takes_v1 t WHERE t.lot_id=l.id),0) AS left
    FROM stock_lots_v1 l WHERE l.id=?`, lotId);
  if (!lot || Number(lot.left) < milliQty) return false;
  store.run('INSERT INTO stock_lot_takes_v1(sale_id,lot_id,milli_qty,created_at) VALUES(?,?,?,?) ON CONFLICT(sale_id,lot_id) DO UPDATE SET milli_qty=milli_qty+excluded.milli_qty', saleId, lotId, milliQty, now);
  return true;
}

/**
 * Bring the recorded batches down to match a physical count.
 *
 * A stocktake that finds less than the books say is usually a write-off a person made in the aisle:
 * breakage, an expired carton, a supplier taking back a crate. The shelf number falls either way, but
 * if the batches kept their old quantities the store would hold "stock" that does not exist — and the
 * next sale would take it from a lot that is not there. So the shortfall is removed from the batches
 * the way a sale removes it: earliest expiry first, because that is also the order a storekeeper
 * would pull from the shelf.
 *
 * A count above the books adds nothing to any batch: goods that appeared from nowhere have no known
 * delivery, and inventing one would be worse than leaving them as shelf stock without a batch.
 */
/**
 * Bring the batches down to the shelf, whatever caused the shelf to fall.
 *
 * A sale takes from the batches itself, so it is already consistent. Everything else that lowers
 * `warehouse_stock` does not know which batch it removed — a supplier return, a manual write-off, a
 * stocktake — and the batches stay where they were. That is how a returned expired lot ends up
 * «still there» on paper: the shelf says zero, the lot still claims its quantity, and every later
 * sale of that product is refused with LOT_EXPIRED. A stocktake cannot repair it either, because the
 * shelf is already correct, so the count finds no difference and `shrinkLotsTo` never runs.
 *
 * So the rule is stated once, after any decrease: the batches may never claim more than the shelf
 * holds. Called from a transaction, like every other write here.
 */
export function capLotsToShelf(store: Store, warehouseId: string, productId: string, reason: string): number {
  const shelf = Number(store.get('SELECT milli_qty AS n FROM warehouse_stock WHERE warehouse_id=? AND product_id=?', warehouseId, productId)?.n ?? 0);
  const lots = lotsFor(store, warehouseId, productId).reduce((sum, lot) => sum + lot.left, 0);
  // A shelf that is larger than the batches is the other, harmless direction: goods without a known
  // delivery. Only an excess of batch over shelf is a lie that blocks sales.
  if (lots <= shelf) return 0;
  shrinkLotsTo(store, warehouseId, productId, lots - shelf, reason);
  return lots - shelf;
}

export function shrinkLotsTo(store: Store, warehouseId: string, productId: string, milliQty: number, takeKey: string): void {
  if (milliQty <= 0) return;
  const lots = store.all(`SELECT l.id,l.expires_on AS expiresOn,
      l.milli_qty - COALESCE((SELECT SUM(t.milli_qty) FROM stock_lot_takes_v1 t WHERE t.lot_id=l.id),0) AS left
    FROM stock_lots_v1 l WHERE l.warehouse_id=? AND l.product_id=?
    ORDER BY (l.expires_on IS NULL), l.expires_on, l.created_at`, warehouseId, productId) as Array<{ id: string; expiresOn: string | null; left: number }>;
  let remaining = milliQty;
  for (const lot of lots) {
    if (remaining <= 0) break;
    const available = Number(lot.left);
    if (available <= 0) continue;
    const take = Math.min(available, remaining);
    // The key is the caller's request id, never a free-text reason: two stocktakes with the same
    // reason are two different counts, and sharing a key would merge their quantities into one row.
    store.run('INSERT INTO stock_lot_takes_v1(sale_id,lot_id,milli_qty,created_at) VALUES(?,?,?,?) ON CONFLICT(sale_id,lot_id) DO UPDATE SET milli_qty=milli_qty+excluded.milli_qty',
      takeKey.slice(0, 120), lot.id, take, Date.now());
    remaining -= take;
  }
}
