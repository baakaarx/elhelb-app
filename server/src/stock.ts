import { Router } from 'express';
import { capLotsToShelf, shrinkLotsTo, takeFromLot } from './stockLots.js';
import { recordInventoryLoss } from './inventoryLoss.js';
import { z } from 'zod';
import type { Store } from './db.js';

/**
 * «الجرد والتسويات».
 *
 * The book and the shelf disagree, and until now the only way to fix the book was a manual
 * «تسجيل حركة» with a note — which the history shows as an ordinary movement, with no record of
 * what the counter actually found. Two operations fix that, and both write an ordinary inventory
 * movement so the warehouse history stays the single place that explains a balance:
 *
 *   - **جرد**: the counter enters what he found; the server compares it with the book, records both
 *     numbers and the difference, and moves the stock by that difference only.
 *   - **التسويات**: the list above, beside the hand-entered write-downs, so an owner can see why
 *     every non-sale kilogram left.
 *
 * `POST /supplier-returns` used to live here. It is gone with the purchases feature: we manufacture
 * what we sell, so there is no supplier to send goods back to. The tables and the rows written by
 * earlier builds stay — a historical credit note is a fact about a month that has already closed.
 *
 * Rules kept on purpose:
 *   - a count is never allowed to invent stock in a warehouse that does not hold the item, and a
 *     count of a damaged warehouse is refused like every other manual movement;
 *   - the same request id is the same operation (a phone retry after a lost response), and a
 *     different payload with the same id is a conflict;
 *   - the diff is computed inside the transaction against the locked book quantity, never against
 *     the number the screen was showing when the counter started typing.
 */

const id = z.uuid();
const warehouseId = z.string().trim().min(1).max(64);
const productId = z.string().trim().min(1).max(64);
const qty = z.number().finite().nonnegative().max(1_000_000_000);
const reason = z.string().trim().min(3).max(500);

const countBody = z.object({
  id,
  warehouseId,
  productId,
  /** What the counter physically found, in the product's own unit. */
  countedQty: qty,
  reason,
}).strict();

/** Thousandths of a unit, the scale `warehouse_stock` uses. */
const milli = (value: number) => Math.round(value * 1000);

type Outcome = 'ok' | 'replay' | 'conflict' | 'warehouse' | 'product' | 'damaged' | 'no-stock' | 'short' | 'lot_short';

export function createStockRouter(store: Store) {
  const router = Router();

  const isAdmin = (res: any) => res.locals.user.role === 'admin';

  /** The book quantity, or null when this warehouse has never held the item. */
  const bookOf = (warehouse: string, product: string) => {
    const row = store.get('SELECT milli_qty AS milliQty FROM warehouse_stock WHERE warehouse_id=? AND product_id=?', warehouse, product);
    return row ? Number(row.milliQty) : null;
  };
  const damaged = (warehouse: string) => Boolean(store.get('SELECT 1 FROM damaged_warehouse_v1 WHERE warehouse_id=?', warehouse));

  /**
   * A stocktake. The movement is the difference only — counting what is already on the book writes
   * no movement at all, so a warehouse counted a hundred times does not gain a hundred rows.
   */
  router.post('/counts', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'الجرد للمكتب فقط.' }); return; }
    const parsed = countBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'راجع بيانات الجرد: المخزن والصنف والكمية الفعلية والسبب.' }); return; }
    const data = parsed.data;
    const countMilli = milli(data.countedQty);
    if (Math.abs(data.countedQty * 1000 - countMilli) > 1e-6) { res.status(400).json({ error: 'الكمية تقبل لحد ٣ أرقام بعد العلامة العشرية.' }); return; }
    if (!Number.isSafeInteger(countMilli)) { res.status(400).json({ error: 'الكمية كبيرة جدًا.' }); return; }
    const actor = res.locals.user;
    const request = JSON.stringify(data);
    let outcome = 'ok' as Outcome;
    let book = 0, diff = 0;
    try {
      store.transaction(() => {
        const previous = store.get('SELECT actor_id,request_json,book_milli_qty AS book,diff_milli_qty AS diff FROM stocktakes_v1 WHERE id=?', data.id);
        if (previous) {
          // The same count, replayed: report the numbers that were recorded, not new ones.
          outcome = String(previous.actor_id) === actor.id && String(previous.request_json ?? '') === request ? 'replay' : 'conflict';
          book = Number(previous.book); diff = Number(previous.diff);
          return;
        }
        if (store.get('SELECT 1 FROM cancelled_warehouse_requests_v1 WHERE id=?', data.id)) { outcome = 'conflict'; return; }
        if (!store.get('SELECT id FROM warehouses WHERE id=?', data.warehouseId)) { outcome = 'warehouse'; return; }
        if (!store.get('SELECT id FROM products WHERE id=?', data.productId)) { outcome = 'product'; return; }
        if (damaged(data.warehouseId)) { outcome = 'damaged'; return; }
        const current = bookOf(data.warehouseId, data.productId);
        // A stocktake cannot create a balance in a warehouse that never held the item: that is an
        // opening balance, and it has its own route with its own checks.
        if (current === null) { outcome = 'no-stock'; return; }
        book = current;
        diff = countMilli - current;
        if (diff !== 0) {
          const next = current + diff;
          if (!Number.isSafeInteger(next) || next < 0) { outcome = 'short'; return; }
          store.run('UPDATE warehouse_stock SET milli_qty=? WHERE warehouse_id=? AND product_id=?', next, data.warehouseId, data.productId);
          store.run(`INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_id,actor_name,created_at)
            VALUES(?,?,?,?,?,?,?,'count',?,?,?)`,
            data.id, 'count', data.productId,
            diff < 0 ? data.warehouseId : null, diff > 0 ? data.warehouseId : null,
            Math.abs(diff), data.reason, actor.id, actor.name, Date.now());
          // A shortfall is usually a write-off a person made in the aisle. The batches have to come
          // down with the shelf, or the next sale would take goods that no longer exist.
          if (diff < 0) {
            shrinkLotsTo(store, data.warehouseId, data.productId, -diff, data.id);
            /*
             * A shortfall is money, not just a smaller number.
             *
             * Until this, the goods left the shelf and their cost left the books with them — nothing
             * recorded what the shop had paid for them, so the loss screen could not exist and the
             * profit report only ever described the goods that sold. A count that finds more stock
             * is not a loss and gets no row.
             */
            recordInventoryLoss(store, {
              movementId: data.id, productId: data.productId, warehouseId: data.warehouseId,
              milliQty: -diff, source: 'stocktake',
            });
          }
        }
        store.run(`INSERT INTO stocktakes_v1(id,warehouse_id,product_id,count_milli_qty,book_milli_qty,diff_milli_qty,reason,actor_id,actor_name,created_at,request_json)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          data.id, data.warehouseId, data.productId, countMilli, book, diff, data.reason, actor.id, actor.name, Date.now(), request);
        store.audit(actor.id, 'warehouse.stocktake', {
          stocktakeId: data.id, warehouseId: data.warehouseId, productId: data.productId,
          countedQty: data.countedQty, bookQty: book / 1000, diffQty: diff / 1000,
        });
      });
    } catch (error) { throw error; }
    if (outcome === 'conflict') { res.status(409).json({ error: 'رقم الجرد مستخدم لعملية مختلفة.', code: 'REQUEST_CONFLICT' }); return; }
    if (outcome === 'warehouse') { res.status(400).json({ error: 'المخزن غير موجود.' }); return; }
    if (outcome === 'product') { res.status(400).json({ error: 'الصنف غير موجود.' }); return; }
    if (outcome === 'damaged') { res.status(409).json({ error: 'مخزن التالف للعرض واستقبال مرتجعات الفواتير فقط؛ لا يُجرد ولا يُسوّى يدويًا.', code: 'DAMAGED_READ_ONLY' }); return; }
    if (outcome === 'no-stock') { res.status(409).json({ error: 'الصنف مالوش رصيد في المخزن ده؛ سجّل رصيد افتتاحي بدل الجرد.', code: 'STOCK_NOT_INITIALIZED' }); return; }
    if (outcome === 'short') { res.status(409).json({ error: 'لازم الكمية الفعلية تكون صفر أو أكتر.', code: 'INVALID_COUNT' }); return; }
    res.status(outcome === 'replay' ? 200 : 201).json({
      ok: true, duplicate: outcome === 'replay', requestId: data.id,
      stocktake: { id: data.id, bookQty: book / 1000, countedQty: countMilli / 1000, diffQty: diff / 1000 },
    });
  });

  /** The correction history: every count and every hand-entered write-down, newest first. */
  router.get('/settlements', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'التسويات للمكتب فقط.' }); return; }
    const warehouse = typeof req.query.warehouseId === 'string' && req.query.warehouseId ? req.query.warehouseId : undefined;
    const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit) || 100)));
    const where = warehouse ? 'WHERE s.warehouse_id=?' : '';
    const counts = store.all(`SELECT s.id,s.warehouse_id AS warehouseId,w.name AS warehouseName,p.name AS productName,p.unit,p.unit_size AS unitSize,
      s.count_milli_qty AS countQty,s.book_milli_qty AS bookQty,s.diff_milli_qty AS diffQty,s.reason,s.actor_name AS actorName,s.created_at AS createdAt
      FROM stocktakes_v1 s JOIN warehouses w ON w.id=s.warehouse_id JOIN products p ON p.id=s.product_id
      ${where} ORDER BY s.created_at DESC,s.rowid DESC LIMIT ?`, ...(warehouse ? [warehouse, limit] : [limit]));
    // Hand-entered write-downs. Every other way stock leaves a shelf has a line on this screen —
    // a sale is on the invoice, a stocktake is in `counts` — and a manual `out` was the one that
    // moved the balance and trimmed the lots with nothing to explain either. `source` is how this
    // became answerable: `kind` alone could not tell a sale (which also writes `out`) from somebody
    // balancing a shelf by hand.
    /*
     * Goods that came back from a customer damaged.
     *
     * Sound returns never appear here — they go back on the shelf they left and the invoice explains
     * them. Damaged ones are the exception: they left a sale and arrived somewhere that cannot sell
     * them, so this is the only place that says what they were worth and where they went. The
     * customer-side detail lives in `office_correction_lines_v1`; the destination is in
     * `damaged_return_lines_v1`.
     */
    const damagedReturns = store.all(`SELECT d.correction_id AS correctionId,d.line_id AS lineId,d.milli_qty AS qty,d.warehouse_id AS warehouseId,
        w.name AS warehouseName,l.product_name AS productName,l.unit,l.unit_size AS unitSize,
        c.reason,c.actor_name AS actorName,c.created_at AS createdAt
      FROM damaged_return_lines_v1 d
      JOIN office_corrections_v1 c ON c.id=d.correction_id
      JOIN office_sales_lines_v1 l ON l.id=d.line_id
      LEFT JOIN warehouses w ON w.id=d.warehouse_id
      ${warehouse ? "WHERE l.sale_id IN (SELECT id FROM office_sales_v1 WHERE warehouse_id=?)" : ''}
      ORDER BY c.created_at DESC,c.rowid DESC LIMIT ?`, ...(warehouse ? [warehouse, limit] : [limit]));
    const manualOut = store.all(`SELECT m.id,m.from_warehouse_id AS warehouseId,w.name AS warehouseName,
      p.name AS productName,p.unit,p.unit_size AS unitSize,m.milli_qty AS qty,m.note AS reason,
      m.actor_name AS actorName,m.created_at AS createdAt
      FROM inventory_movements m JOIN warehouses w ON w.id=m.from_warehouse_id JOIN products p ON p.id=m.product_id
      WHERE m.kind='out' AND m.source='manual'
      ${warehouse ? 'AND m.from_warehouse_id=?' : ''} ORDER BY m.created_at DESC,m.rowid DESC LIMIT ?`,
      ...(warehouse ? [warehouse, limit] : [limit]));
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      counts: counts.map((row: any) => ({
        ...row,
        countQty: Number(row.countQty) / 1000, bookQty: Number(row.bookQty) / 1000, diffQty: Number(row.diffQty) / 1000,
      })),
      damagedReturns: damagedReturns.map((row: any) => ({ ...row, qty: Number(row.qty) / 1000 })),
      manualOut: manualOut.map((row: any) => ({ ...row, qty: Number(row.qty) / 1000 })),
    });
  });

  return router;
}
