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

export function createStockLotsRouter(store: Store, timezone: string) {
  const router = Router();
  const isAdmin = (res: any) => res.locals.user.role === 'admin';
  /*
   * Office only — and the message used to say «للمكتب والمخازن فقط» while the check refused
   * warehouse accounts. `requireAuth` confines a warehouse-scope session to /api/warehouse/*,
   * so /api/stock/lots and /api/stock/expiring answer 403 for it before this line is reached.
   * The dashboard hides the whole screen from that account, so nobody hits it today; the lie
   * only became visible to whoever widens the screen next. The copy now matches the check.
   */

  const shape = (row: any, today: string) => ({
    id: row.id,
    warehouseId: row.warehouseId, warehouseName: row.warehouseName,
    productId: row.productId, productName: row.productName, unit: row.unit, unitSize: row.unitSize,
    batch: row.batch,
    expiresOn: row.expiresOn ?? null,
    daysLeft: daysLeft(row.expiresOn ?? null, today),
    /** What is still on the shelf in this lot: received minus what invoices took from it. */
    qty: Number(row.received) / 1000 - Number(row.taken) / 1000,
    receivedAt: row.createdAt,
  });

  const select = `SELECT l.id,l.warehouse_id AS warehouseId,w.name AS warehouseName,l.product_id AS productId,p.name AS productName,
      p.unit,p.unit_size AS unitSize,l.batch,l.expires_on AS expiresOn,l.created_at AS createdAt,
      l.milli_qty AS received,
      COALESCE((SELECT SUM(t.milli_qty) FROM stock_lot_takes_v1 t WHERE t.lot_id=l.id),0) AS taken
    FROM stock_lots_v1 l JOIN warehouses w ON w.id=l.warehouse_id JOIN products p ON p.id=l.product_id`;

  /**
   * A delivery. The lot and the stock increase are written in one transaction, so a lot can never
   * claim goods that the warehouse does not hold.
   */
  router.post('/lots', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'تشغيلات المخزون لموظفي المكتب فقط.' }); return; }
    const parsed = receiveBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'راجع بيانات التشغيلة: الصنف ورقم التشغيلة والتاريخ والكمية.' }); return; }
    const data = parsed.data, receiveMilli = milli(data.qty), actor = res.locals.user;
    if (receiveMilli < 1) { res.status(400).json({ error: 'الكمية لازم تكون أكبر من صفر.' }); return; }
    if (Math.abs(data.qty * 1000 - receiveMilli) > 1e-6) { res.status(400).json({ error: 'الكمية تقبل لحد ٣ أرقام بعد العلامة العشرية.' }); return; }
    if (data.expiresOn && !Number.isFinite(Date.parse(`${data.expiresOn}T00:00:00Z`))) { res.status(400).json({ error: 'تاريخ الصلاحية غير صحيح.' }); return; }
    type Outcome = 'ok' | 'replay' | 'conflict' | 'warehouse' | 'product' | 'damaged' | 'no-stock';
    let outcome = 'ok' as Outcome;
    try {
      store.transaction(() => {
        const previous = store.get('SELECT id,warehouse_id AS warehouseId,product_id AS productId,batch,expires_on AS expiresOn,milli_qty AS qty FROM stock_lots_v1 WHERE id=?', data.id);
        if (previous) {
          // The same delivery replayed: same batch, same date, same quantity. Anything else under
          // the same id is a different delivery and must not be merged into this one.
          outcome = String(previous.warehouseId) === data.warehouseId && String(previous.productId) === data.productId
            && String(previous.batch) === data.batch && String(previous.expiresOn ?? '') === String(data.expiresOn ?? '')
            && Number(previous.qty) === receiveMilli ? 'replay' : 'conflict';
          return;
        }
        if (store.get('SELECT 1 FROM cancelled_warehouse_requests_v1 WHERE id=?', data.id)) { outcome = 'conflict'; return; }
        if (!store.get('SELECT id FROM warehouses WHERE id=?', data.warehouseId)) { outcome = 'warehouse'; return; }
        if (!store.get('SELECT id FROM products WHERE id=?', data.productId)) { outcome = 'product'; return; }
        if (store.get('SELECT 1 FROM damaged_warehouse_v1 WHERE warehouse_id=?', data.warehouseId)) { outcome = 'damaged'; return; }
        // A batch is stock that arrived; a warehouse with no balance for the item needs an opening
        // balance first, exactly like an ordinary movement.
        if (!store.get('SELECT 1 FROM warehouse_stock WHERE warehouse_id=? AND product_id=?', data.warehouseId, data.productId)) { outcome = 'no-stock'; return; }
        store.run('UPDATE warehouse_stock SET milli_qty=milli_qty+? WHERE warehouse_id=? AND product_id=?', receiveMilli, data.warehouseId, data.productId);
        store.run(`INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_id,actor_name,created_at)
          VALUES(?,?,?,?,?,?,?,'lot_receipt',?,?,?)`, data.id, 'in', data.productId, null, data.warehouseId, receiveMilli,
          `تشغيلة ${data.batch}${data.expiresOn ? ` · صلاحية ${data.expiresOn}` : ''}`, actor.id, actor.name, Date.now());
        store.run(`INSERT INTO stock_lots_v1(id,warehouse_id,product_id,batch,expires_on,milli_qty,movement_id,created_at)
          VALUES(?,?,?,?,?,?,?,?)`, data.id, data.warehouseId, data.productId, data.batch, data.expiresOn ?? null, receiveMilli, data.id, Date.now());
        store.audit(actor.id, 'warehouse.lot.receive', { lotId: data.id, warehouseId: data.warehouseId, productId: data.productId, batch: data.batch, expiresOn: data.expiresOn ?? null, qty: data.qty });
      });
    } catch (error) { throw error; }
    if (outcome === 'conflict') { res.status(409).json({ error: 'رقم التشغيلة مستخدم لاستلام مختلف.', code: 'REQUEST_CONFLICT' }); return; }
    if (outcome === 'warehouse') { res.status(400).json({ error: 'المخزن غير موجود.' }); return; }
    if (outcome === 'product') { res.status(400).json({ error: 'الصنف غير موجود.' }); return; }
    if (outcome === 'damaged') { res.status(409).json({ error: 'مخزن التالف للعرض واستقبال مرتجعات الفواتير فقط.', code: 'DAMAGED_READ_ONLY' }); return; }
    if (outcome === 'no-stock') { res.status(409).json({ error: 'الصنف مالوش رصيد في المخزن ده؛ سجّل رصيد افتتاحي الأول.', code: 'STOCK_NOT_INITIALIZED' }); return; }
    const today = officeToday(timezone);
    const row = store.get(`${select} WHERE l.id=?`, data.id);
    res.status(outcome === 'replay' ? 200 : 201).json({ ok: true, duplicate: outcome === 'replay', lot: shape(row, today) });
  });

  /** The lots on the shelf, optionally for one warehouse or item, with what is left in each. */
  /**
   * Give a batch a name for stock that was already on the shelf.
   *
   * The opening balance is entered before anyone records deliveries, so it has no batch — and a sale
   * that asks the batches to cover it is refused with LOT_SHORT even when the shelf plainly holds the
   * goods. The office can now say «these 40 sacks are batch B-2026-03» and the batches stop lying.
   *
   * This never moves stock: it only says which delivery the existing shelf stock came from, so the
   * amount is capped by the unbatched remainder — the shelf minus what the batches already claim.
   */
  router.post('/lots/assign', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'تشغيلات المخزون لموظفي المكتب فقط.' }); return; }
    const parsed = z.object({
      id: z.uuid(),
      warehouseId: z.string().trim().min(1).max(64),
      productId: z.string().trim().min(1).max(64),
      /** An existing batch, or a new one with `batch` and `expiresOn` for an opening balance. */
      lotId: z.string().trim().min(1).max(64).optional(),
      batch: z.string().trim().min(1).max(120).optional(),
      expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isCalendarDate, 'التاريخ غير موجود في التقويم.').nullish(),
      qty: z.number().finite().positive().max(1_000_000_000),
    }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'راجع بيانات الإسناد: المخزن والصنف والكمية، ومعها تشغيلة قائمة أو رقم وتاريخ تشغيلة جديدة.' }); return; }
    const data = parsed.data, amount = milli(data.qty), actor = res.locals.user;
    if (amount < 1) { res.status(400).json({ error: 'الكمية لازم تكون أكبر من صفر.' }); return; }
    if (Math.abs(data.qty * 1000 - amount) > 1e-6) { res.status(400).json({ error: 'الكمية تقبل لحد ٣ أرقام بعد العلامة العشرية.' }); return; }
    if (!data.lotId && !data.batch) { res.status(400).json({ error: 'اختار تشغيلة قائمة، أو اكتب رقم تشغيلة وتاريخها.' }); return; }
    type AssignOutcome = 'ok' | 'replay' | 'conflict' | 'warehouse' | 'product' | 'lot' | 'over';
    // Returned from the transaction rather than assigned to a captured `let`: TypeScript then knows
    // the value can be any of these, and the branches below are reachable.
    // `store.transaction` returns nothing, so the outcome travels in a holder the transaction writes
    // and the branches below read. Typed as the union so every case is visible to the checker.
    const result: { value: AssignOutcome } = { value: 'ok' };
    try {
      store.transaction(() => {
        // Idempotent on the request id: a phone retrying after a lost response is the same assignment.
        const previous = store.get('SELECT warehouse_id AS w,product_id AS p,milli_qty AS q FROM stock_lot_assignments_v1 WHERE id=?', data.id);
        if (previous) {
          result.value = String(previous.w) === data.warehouseId && String(previous.p) === data.productId && Number(previous.q) === amount ? 'replay' : 'conflict';
          return;
        }
        if (!store.get('SELECT id FROM warehouses WHERE id=?', data.warehouseId)) { result.value = 'warehouse'; return; }
        if (!store.get('SELECT id FROM products WHERE id=?', data.productId)) { result.value = 'product'; return; }
        const shelf = Number(store.get('SELECT milli_qty AS n FROM warehouse_stock WHERE warehouse_id=? AND product_id=?', data.warehouseId, data.productId)?.n ?? 0);
        const claimed = lotsFor(store, data.warehouseId, data.productId).reduce((sum, lot) => sum + lot.left, 0);
        // Only the part of the shelf no batch accounts for can be given a batch.
        if (amount > shelf - claimed) { result.value = 'over'; return; }
        let lotId = data.lotId;
        if (lotId) {
          if (!store.get('SELECT 1 FROM stock_lots_v1 WHERE id=? AND warehouse_id=? AND product_id=?', lotId, data.warehouseId, data.productId)) { result.value = 'lot'; return; }
        } else {
          if (data.expiresOn && !Number.isFinite(Date.parse(`${data.expiresOn}T00:00:00Z`))) { result.value = 'lot'; return; }
          lotId = randomUUID();
          // A delivery recorded now, with the quantity the assignment names; the stock itself already
          // exists, which is why no inventory movement is written.
          // `movement_id` stays null on purpose: no goods moved. The row is a name for stock that was
          // already on the shelf, and its quantity is set by the assignment below.
          store.run(`INSERT INTO stock_lots_v1(id,warehouse_id,product_id,batch,expires_on,milli_qty,movement_id,created_at)
            VALUES(?,?,?,?,?,?,?,?)`, lotId, data.warehouseId, data.productId, data.batch, data.expiresOn ?? null, 0, null, Date.now());
        }
        store.run('INSERT INTO stock_lot_assignments_v1(id,warehouse_id,product_id,lot_id,milli_qty,actor_id,actor_name,created_at) VALUES(?,?,?,?,?,?,?,?)',
          data.id, data.warehouseId, data.productId, lotId, amount, actor.id, actor.name, Date.now());
        // The lot's own quantity is raised by the assignment; `left` is what the shelf thinks it holds.
        store.run('UPDATE stock_lots_v1 SET milli_qty=milli_qty+? WHERE id=?', amount, lotId);
        store.audit(actor.id, 'stock.lot_assigned', { assignmentId: data.id, lotId, warehouseId: data.warehouseId, productId: data.productId, qty: data.qty });
      });
    } catch (error) { console.error('[stock] lot assignment failed', error); throw error; }
    const outcome = result.value;
    if (outcome === 'conflict') { res.status(409).json({ error: 'رقم العملية مستخدم لبيانات مختلفة.', code: 'REQUEST_CONFLICT' }); return; }
    if (outcome === 'warehouse') { res.status(404).json({ error: 'المخزن غير موجود.' }); return; }
    if (outcome === 'product') { res.status(404).json({ error: 'الصنف غير موجود.' }); return; }
    if (outcome === 'lot') { res.status(404).json({ error: 'التشغيلة دي مش موجودة في المخزن ده لنفس الصنف.' }); return; }
    if (outcome === 'over') {
      const shelf = Number(store.get('SELECT milli_qty AS n FROM warehouse_stock WHERE warehouse_id=? AND product_id=?', data.warehouseId, data.productId)?.n ?? 0);
      const claimed = lotsFor(store, data.warehouseId, data.productId).reduce((sum, lot) => sum + lot.left, 0);
      res.status(409).json({
        error: 'الكمية أكبر من الرصيد اللي لسه من غير تشغيلة في المخزن ده.',
        code: 'ASSIGNMENT_OVER_UNBATCHED', unbatched: (shelf - claimed) / 1000,
      });
      return;
    }
    res.status(outcome === 'replay' ? 200 : 201).json({ ok: true, duplicate: outcome === 'replay', requestId: data.id, lots: lotsFor(store, data.warehouseId, data.productId).map(lot => ({ id: lot.id, batch: lot.batch, expiresOn: lot.expiresOn, qty: lot.left / 1000 })) });
  });

  router.get('/lots', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'تشغيلات المخزون لموظفي المكتب فقط.' }); return; }
    const where: string[] = [];
    const params: any[] = [];
    if (typeof req.query.warehouseId === 'string' && req.query.warehouseId) { where.push('l.warehouse_id=?'); params.push(req.query.warehouseId); }
    if (typeof req.query.productId === 'string' && req.query.productId) { where.push('l.product_id=?'); params.push(req.query.productId); }
    // `hasLeft=1` is the shelf as it stands: an empty lot is history, not stock.
    if (req.query.hasLeft === '1') where.push('l.milli_qty > COALESCE((SELECT SUM(t2.milli_qty) FROM stock_lot_takes_v1 t2 WHERE t2.lot_id=l.id),0)');
    const rows = store.all(`${select}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
      ORDER BY (l.expires_on IS NULL), l.expires_on, l.created_at LIMIT 500`, ...params);
    const today = officeToday(timezone);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ lots: rows.map(row => shape(row, today)).filter(lot => lot.qty > 0 || req.query.hasLeft !== '1'), today });
  });

  /**
   * What needs attention: lots already past their date, and lots expiring within `days` (30 by
   * default). Expired stock is not deleted and not silently written off — an operator decides.
   */
  router.get('/expiring', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'تشغيلات المخزون لموظفي المكتب فقط.' }); return; }
    const days = Math.min(365, Math.max(1, Math.floor(Number(req.query.days) || 30)));
    const today = officeToday(timezone);
    // Filter before the limit. Selecting 500 rows and dropping the far-future ones afterwards
    // truncated the list on a busy catalogue — the very lots about to expire could be the ones cut.
    // Lots with no expiry date never appear here: they cannot expire.
    const scoped = typeof req.query.warehouseId === 'string' && req.query.warehouseId;
    const rows = store.all(`${select}
      WHERE l.expires_on IS NOT NULL AND l.expires_on <= ?
        AND l.milli_qty > COALESCE((SELECT SUM(t.milli_qty) FROM stock_lot_takes_v1 t WHERE t.lot_id=l.id),0)
        ${scoped ? 'AND l.warehouse_id=?' : ''}
      ORDER BY l.expires_on, l.created_at LIMIT 500`, addDays(today, days), ...(scoped ? [scoped] : []));
    const lots = rows.map(row => shape(row, today));
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      today, days,
      expired: lots.filter(lot => (lot.daysLeft as number) < 0),
      soon: lots.filter(lot => (lot.daysLeft as number) >= 0),
    });
  });

  return router;
}

/** Exported for the sales router: the lots a sale may draw from, oldest expiry first. */
/**
 * The batches of one item on one shelf, earliest expiry first, with what is left of each.
 *
 * This is the single ordering the whole module agrees on: a sale takes from the front of it, a
 * stocktake shrinks it from the front, and a transfer moves from the front. Keeping the query in one
 * place is what stops those three from drifting into three slightly different definitions of «oldest».
 */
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
