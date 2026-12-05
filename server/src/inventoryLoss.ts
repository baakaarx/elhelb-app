import type { Store } from './db.js';

/**
 * «تكلفة الفاقد» — what stock was worth when it left the shelf without being sold.
 *
 * Sold goods carry a cost line, so their margin is real. Goods that left another way — a write-off, a
 * stocktake shortfall, a crate moved to the damaged shelf — carried nothing at all, so their cost
 * simply left the books without a trace. The shop paid for those goods; the money is gone whether or
 * not an invoice explains it. A profit figure that only describes the goods that sold is half a
 * report, and it is the flattering half.
 *
 * Two rules are deliberately the same as everywhere else in this system:
 *
 *   - **The cost is recorded, never recomputed.** What a crate was worth in October is a fact about
 *     October. Recomputing it later from a changed average would restate a closed month.
 *   - **Unknown cost is not zero cost.** A product nobody has ever priced gets no row here rather
 *     than a row saying «this was free». The loss screen counts those separately and says the total
 *     is lower than the truth, which is a sentence an owner can act on; a silent zero is not.
 */

export type LossSource = 'stocktake' | 'manual' | 'supplier_return' | 'damaged';

/**
 * Records what left the shelf, at the product's running average cost.
 *
 * Returns the row it wrote, or null when the product has no recorded cost — the caller is expected to
 * keep going either way: a write-off that is refused because nobody priced the item would leave the
 * shelf and the book disagreeing, which is worse than an unpriced loss.
 *
 * Must be called inside the same transaction as the movement it describes, so the two can never
 * disagree about whether the goods left.
 */
export function recordInventoryLoss(
  store: Store,
  input: {
    movementId: string;
    productId: string;
    warehouseId: string;
    milliQty: number;
    source: LossSource;
    /** Overrides the average cost — used when the cost is known exactly, e.g. a damaged return. */
    unitCostMilli?: number | null;
    at?: number;
  },
): { unitCostMilli: number; amountPiasters: number } | null {
  if (!Number.isFinite(input.milliQty) || input.milliQty <= 0) return null;
  // A loss already recorded for this movement is the same loss: a retried request must not double it.
  if (store.get('SELECT 1 FROM inventory_loss_values_v1 WHERE movement_id=?', input.movementId)) return null;
  let unitCostMilli: number | null;
  if (input.unitCostMilli !== undefined) {
    unitCostMilli = input.unitCostMilli;
  } else {
    const row = store.get('SELECT avg_cost_milli_piasters AS cost FROM products WHERE id=?', input.productId);
    unitCostMilli = row && row.cost !== null && row.cost !== undefined ? Number(row.cost) : null;
  }
  if (unitCostMilli === null || unitCostMilli < 0) return null;
  /*
   * Both numbers are «per thousand» but of different things — thousandths of a piaster per unit, and
   * thousandths of a unit — so the two thousands cancel and the result is whole piasters. Dividing
   * once more is the bug that makes a 100-pound sack look like 100,000 pounds of loss.
   */
  const amountPiasters = Math.round(unitCostMilli * input.milliQty / 1_000_000);
  store.run(`INSERT INTO inventory_loss_values_v1(movement_id,product_id,warehouse_id,milli_qty,unit_cost_milli_piasters,amount_piasters,source,created_at)
    VALUES(?,?,?,?,?,?,?,?)`,
    input.movementId, input.productId, input.warehouseId, input.milliQty, unitCostMilli, amountPiasters,
    input.source, input.at ?? Date.now());
  return { unitCostMilli, amountPiasters };
}

/** Every movement kind that takes stock off a shelf for a reason that is not a sale. */
export const LOSS_MOVEMENT_KINDS = ['out', 'count', 'adjust', 'supplier_return'] as const;

/**
 * Rebuilds the running average a product carried at a given moment, the way `nextAverage` in
 * purchases.ts built it: the receipts' weighted average *up to that moment*, moving only on receipt.
 *
 * This is the difference between a backfill that is honest and one that invents history. Pricing an
 * old write-off at today's average restates a month that closed months ago — a crate written off in
 * October was worth what the shop had paid in October, and the owner has already read that month's
 * numbers. What is reconstructed is what the system actually knew, not a better guess at it.
 *
 * Later quantities cancelling a receipt are not replayed here: cancelling a purchase also recomputes
 * the average from the surviving receipts, so the surviving set *is* the history.
 */
function averageAt(store: Store, productId: string, at: number): number | null {
  const row = store.get(`SELECT SUM(r.unit_cost_piasters * r.milli_qty) AS weighted, SUM(r.milli_qty) AS qty
    FROM purchase_receipts_v1 r
    WHERE r.product_id=? AND r.created_at<=?
      AND NOT EXISTS(SELECT 1 FROM cancelled_purchases_v1 c WHERE c.id=r.id)`,
    productId, at) as Record<string, any> | undefined;
  const qty = Number(row?.qty ?? 0);
  // No receipt yet: the shop had no recorded cost, so the loss is unpriced, not free.
  if (!row || qty <= 0) return null;
  // price per unit (piasters) → thousandths of a piaster per unit, the scale products store.
  return Math.round(Number(row.weighted) / qty * 1000);
}

/**
 * Brings a database that was running before this table existed up to date.
 *
 * The movements are already on file; what is missing is the money. Idempotent: a second run finds
 * every movement already recorded and writes nothing, so it is safe to run at every boot.
 *
 * Conservative in three deliberate ways:
 *
 *   - **Sales are skipped.** Their cost is already recorded per line in `office_sale_line_costs_v1`,
 *     and a second row here would count the same goods twice — the profit report would invent a loss
 *     for every good sale on the books.
 *   - **The cost is the average at the movement's own moment**, not today's (see `averageAt`).
 *   - **A movement with no cost behind it is left unpriced** rather than guessed at, and the report
 *     counts it.
 */
export function backfillInventoryLoss(store: Store): number {
  const rows = store.all(`SELECT m.id, m.product_id AS productId,
      COALESCE(m.from_warehouse_id, m.to_warehouse_id) AS warehouseId,
      m.milli_qty AS milliQty, m.kind, m.created_at AS createdAt
    FROM inventory_movements m
    WHERE m.kind IN ('out','count','adjust','supplier_return')
      AND COALESCE(m.source,'') NOT IN ('sale','sale_correction')
      -- Belt as well as braces: the source column was itself backfilled from this note, and a
      -- database old enough to predate that column never got the value.
      AND COALESCE(m.note,'') NOT LIKE 'صرف للفاتورة رقم %'
      AND COALESCE(m.from_warehouse_id, m.to_warehouse_id) IS NOT NULL
      AND m.milli_qty > 0
      AND NOT EXISTS(SELECT 1 FROM inventory_loss_values_v1 l WHERE l.movement_id = m.id)`);
  let written = 0;
  store.transaction(() => {
    for (const row of rows) {
      const at = Number(row.createdAt);
      const unitCostMilli = averageAt(store, String(row.productId), at);
      if (unitCostMilli === null) continue;
      const source: LossSource = row.kind === 'count' ? 'stocktake'
        : row.kind === 'supplier_return' ? 'supplier_return'
        : 'manual';
      const result = recordInventoryLoss(store, {
        movementId: String(row.id), productId: String(row.productId), warehouseId: String(row.warehouseId),
        milliQty: Number(row.milliQty), source, unitCostMilli, at,
      });
      if (result) written += 1;
    }
  });
  return written;
}
