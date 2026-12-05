import { Router } from 'express';
import { z } from 'zod';
import type { Store } from './db.js';

/**
 * «المشتريات» — the leg the ERP was missing.
 *
 * Everything else in this system answers «what did we sell» and «what is on the shelf». Nothing
 * answered «what did the goods cost», so the office could read a month of revenue with no way to
 * know whether it made money on it. Stock arrived through a bare warehouse movement that carried no
 * price at all, and a margin computed from that is a guess dressed as a number.
 *
 * A purchase here is a priced document:
 *   - it moves the shelf through an ordinary `inventory_movements` row, so the balance keeps exactly
 *     one explanation (the rule the whole warehouse module already lives by);
 *   - it stores the supplier, their invoice number and the price per **unit**, so a margin is a
 *     subtraction rather than a comparison of packs;
 *   - it updates the product's running average cost. That average is what a sale is costed at when
 *     it commits, so the profit of an old invoice never changes because of a later purchase.
 *
 * The rules this shares with the rest of the system, deliberately:
 *   - the same request id is the same purchase (a retry after a lost response), and a different
 *     payload under the same id is a conflict, never an overwrite;
 *   - a cancelled id is fenced forever, so a delayed request cannot resurrect a purchase the office
 *     has already decided against;
 *   - the quantity, the price and the average are all computed inside the transaction against the
 *     locked row, not from what the screen was showing.
 */

const id = z.uuid();
const warehouseId = z.string().trim().min(1).max(64);
const productId = z.string().trim().min(1).max(64);
const supplier = z.string().trim().min(2, 'اسم المورد مطلوب.').max(200);
/** Per unit, in pounds, as typed. Converted to whole piasters once, here. */
const money = z.number().finite().nonnegative().max(100_000_000);
const qty = z.number().finite().positive().max(1_000_000_000);

const purchaseBody = z.object({
  id,
  warehouseId,
  productId,
  supplier,
  supplierInvoice: z.string().trim().max(80).default(''),
  /** Price of one unit — the same unit a sale price is per. */
  unitCost: money,
  qty,
  /** What was paid now; the rest is owed to the supplier. Defaults to nothing paid. */
  paid: money.default(0),
  note: z.string().trim().max(500).default(''),
  /** What the operator saw on screen, so a purchase cannot land on a changed pack. */
  productSnapshot: z.object({
    name: z.string().max(120), unit: z.string().max(40), unitSize: z.string().max(60), active: z.boolean(),
  }).strict().optional(),
}).strict();

const cancelBody = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

/** Whole piasters from a pounds amount, refusing excess precision rather than rounding it away. */
function piasters(amount: number): number | null {
  const scaled = Math.round(amount * 100);
  return Math.abs(amount * 100 - scaled) > 1e-6 ? null : scaled;
}

type Outcome = 'ok' | 'replay' | 'conflict' | 'cancelled' | 'warehouse' | 'product' | 'damaged' | 'product_changed' | 'precision';

export function createPurchasesRouter(store: Store) {
  const router = Router();
  const isAdmin = (res: any) => res.locals.user.role === 'admin';
  const damaged = (warehouse: string) => Boolean(store.get('SELECT 1 FROM damaged_warehouse_v1 WHERE warehouse_id=?', warehouse));

  /**
   * The running average, weighted by what is actually on hand.
   *
   * A simple average of the last N prices would let one panic purchase of a hundred kilos drag the
   * cost of a ton the wrong way. Weighting by quantity is the honest number: it is what the goods on
   * the shelf cost. When there is no previous cost the first purchase simply *is* the cost.
   */
  const nextAverage = (current: number | null, onHandMilli: number, addedMilli: number, unitCostMilli: number) => {
    if (current === null || onHandMilli <= 0) return unitCostMilli;
    const total = onHandMilli + addedMilli;
    return Math.round((current * onHandMilli + unitCostMilli * addedMilli) / total);
  };

  router.get('/purchases', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'المشتريات للمكتب فقط.' }); return; }
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const rows = store.all(`SELECT p.id, p.supplier, p.supplier_invoice AS supplierInvoice,
        p.unit_cost_piasters AS unitCostPiasters, p.milli_qty AS milliQty, p.paid_piasters AS paidPiasters,
        p.note, p.created_at AS createdAt, p.warehouse_id AS warehouseId, w.name AS warehouseName,
        p.product_id AS productId, pr.name AS productName, pr.unit, pr.unit_size AS unitSize,
        p.actor_name AS actorName,
        (SELECT COUNT(*) FROM cancelled_purchases_v1 c WHERE c.id=p.id) AS cancelled
      FROM purchase_receipts_v1 p
      JOIN warehouses w ON w.id = p.warehouse_id
      JOIN products pr ON pr.id = p.product_id
      ORDER BY p.created_at DESC, p.id LIMIT ? OFFSET ?`, limit + 1, offset) as Array<Record<string, any>>;
    const hasMore = rows.length > limit;
    res.json({
      hasMore, offset, limit,
      purchases: rows.slice(0, limit).map(row => ({
        id: String(row.id), supplier: String(row.supplier), supplierInvoice: String(row.supplierInvoice ?? ''),
        // Pounds, for display; the arithmetic on the server always uses the piaster integers.
        unitCost: Number(row.unitCostPiasters) / 100,
        qty: Number(row.milliQty) / 1000,
        total: Math.round(Number(row.unitCostPiasters) * Number(row.milliQty) / 1000) / 100,
        paid: Number(row.paidPiasters) / 100,
        note: String(row.note ?? ''),
        createdAt: Number(row.createdAt),
        warehouseId: String(row.warehouseId), warehouseName: String(row.warehouseName),
        productId: String(row.productId), productName: String(row.productName),
        unit: String(row.unit), unitSize: String(row.unitSize ?? ''),
        actorName: String(row.actorName),
      })),
    });
  });

  /** What one supplier is owed: purchases minus what was paid on them. */
  router.get('/suppliers', (_req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'المشتريات للمكتب فقط.' }); return; }
    // Both terms are in piasters here: the line value is cost times quantity, and the quantity is
    // stored in thousandths of a unit, so the thousandths come back out in the same division.
    const rows = store.all(`SELECT supplier,
        SUM(COALESCE(unit_cost_piasters,0) * milli_qty / 1000) AS totalPiasters,
        SUM(paid_piasters) AS paidPiasters,
        COUNT(*) AS receipts
      FROM purchase_receipts_v1 GROUP BY supplier ORDER BY totalPiasters DESC`) as Array<Record<string, any>>;
    res.json({
      suppliers: rows.map(row => {
        const total = Math.round(Number(row.totalPiasters)), paid = Number(row.paidPiasters);
        return {
          supplier: String(row.supplier),
          total: total / 100,
          paid: paid / 100,
          // Positive means the shop owes the supplier. The route caps `paid` at the receipt total, so
          // this cannot go negative through it — and it is not clamped here either, because a
          // hand-entered row that does not balance must be visible, not hidden behind a zero.
          owed: (total - paid) / 100,
          receipts: Number(row.receipts),
        };
      }),
    });
  });

  router.post('/purchases', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'تسجيل المشتريات للمكتب فقط.' }); return; }
    const parsed = purchaseBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'راجع بيانات المشترى: المورد والسعر والكمية.', code: 'PURCHASE_INVALID' });
      return;
    }
    const data = parsed.data;
    const unitCost = piasters(data.unitCost);
    const paid = piasters(data.paid);
    const milliQty = Math.round(data.qty * 1000);
    if (unitCost === null || paid === null) {
      res.status(400).json({ error: 'المبلغ يقبل قرشين بعد العلامة العشرية بس.', code: 'AMOUNT_PRECISION' });
      return;
    }
    if (Math.abs(data.qty * 1000 - milliQty) > 1e-6) {
      res.status(400).json({ error: 'الكمية تقبل لحد ٣ أرقام بعد العلامة العشرية.', code: 'QTY_PRECISION' });
      return;
    }
    if (milliQty < 1) { res.status(400).json({ error: 'الكمية لازم تكون أكبر من صفر.', code: 'QTY_POSITIVE' }); return; }
    const total = Math.round(unitCost * milliQty / 1000);
    if (paid > total) {
      // Paying more than a receipt costs is not an overpayment to hold; it is a typo that would turn
      // «what we owe the supplier» negative and quietly reduce another supplier's debt in the total.
      res.status(400).json({ error: 'المدفوع أكبر من قيمة المشترى.', code: 'PAID_OVER_TOTAL' });
      return;
    }
    const actor = res.locals.user;
    const request = JSON.stringify(data);
    let outcome = 'ok' as Outcome;
    let average: number | null = null;
    try {
      store.transaction(() => {
        /*
         * A cancelled id is dead, even though its document is still on file.
         *
         * Checking the receipt first would answer a delayed retry with «already recorded, fine» and
         * put the goods back on the shelf after the office had cancelled them. The fence is the
         * final word, so it is read before the document.
         */
        if (store.get('SELECT 1 FROM cancelled_purchases_v1 WHERE id=?', data.id)) { outcome = 'cancelled'; return; }
        const previous = store.get('SELECT actor_id, request_json FROM purchase_receipts_v1 WHERE id=?', data.id);
        if (previous) {
          outcome = String(previous.actor_id) === actor.id && String(previous.request_json ?? '') === request ? 'replay' : 'conflict';
          return;
        }
        if (!store.get('SELECT id FROM warehouses WHERE id=?', data.warehouseId)) { outcome = 'warehouse'; return; }
        const item = store.get('SELECT * FROM products WHERE id=?', data.productId) as Record<string, any> | undefined;
        if (!item) { outcome = 'product'; return; }
        if (damaged(data.warehouseId)) { outcome = 'damaged'; return; }
        if (data.productSnapshot && (String(item.name) !== data.productSnapshot.name || String(item.unit) !== data.productSnapshot.unit
          || String(item.unit_size ?? '') !== data.productSnapshot.unitSize || Boolean(item.active) !== data.productSnapshot.active)) {
          outcome = 'product_changed'; return;
        }
        // The shelf row must exist: a purchase is an addition to stock that is already recorded, in a
        // warehouse that already holds the item. Inventing the row here would make a mistyped
        // warehouse look like a first delivery and lose the opening balance it replaced.
        const shelf = store.get('SELECT milli_qty FROM warehouse_stock WHERE warehouse_id=? AND product_id=?', data.warehouseId, data.productId);
        if (!shelf) { outcome = 'product'; return; }
        const onHand = Number(shelf.milli_qty);
        const current = item.avg_cost_milli_piasters === null || item.avg_cost_milli_piasters === undefined
          ? null : Number(item.avg_cost_milli_piasters);
        average = nextAverage(current, onHand, milliQty, unitCost * 1000);
        const now = Date.now();
        const movementId = data.id;
        store.run('UPDATE warehouse_stock SET milli_qty=milli_qty+? WHERE warehouse_id=? AND product_id=?', milliQty, data.warehouseId, data.productId);
        store.run(`INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_id,actor_name,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          movementId, 'in', data.productId, null, data.warehouseId, milliQty, `${data.supplier}${data.supplierInvoice ? ` · ${data.supplierInvoice}` : ''}`, 'in', actor.id, actor.name, now);
        store.run(`INSERT INTO purchase_receipts_v1(id,warehouse_id,product_id,supplier,supplier_invoice,unit_cost_piasters,milli_qty,paid_piasters,note,request_json,movement_id,actor_id,actor_name,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          data.id, data.warehouseId, data.productId, data.supplier, data.supplierInvoice, unitCost, milliQty, paid, data.note, request, movementId, actor.id, actor.name, now);
        store.run('UPDATE products SET avg_cost_milli_piasters=? WHERE id=?', average, data.productId);
        store.audit(actor.id, 'warehouse.purchase', {
          purchaseId: data.id, warehouseId: data.warehouseId, productId: data.productId,
          qty: data.qty, unitCost: data.unitCost, paid: data.paid, supplier: data.supplier,
        });
      });
    } catch (error) {
      const message = (error as Error).message;
      if (message === 'SQLITE_CONSTRAINT_FOREIGNKEY' || message.includes('FOREIGN KEY')) { outcome = 'product'; }
      else throw error;
    }
    if (outcome === 'conflict') { res.status(409).json({ error: 'معرّف المشترى مستخدم لعملية مختلفة.', code: 'REQUEST_CONFLICT' }); return; }
    if (outcome === 'cancelled') { res.status(409).json({ error: 'المشترى ده اتوقف قبل التسجيل؛ راجع المخزن قبل المحاولة.', code: 'REQUEST_CANCELLED' }); return; }
    if (outcome === 'warehouse') { res.status(400).json({ error: 'المخزن غير موجود.' }); return; }
    if (outcome === 'product') { res.status(400).json({ error: 'الصنف غير موجود، أو مالوش رصيد مسجل في المخزن ده. سجّل الرصيد الافتتاحي الأول.', code: 'STOCK_NOT_INITIALIZED' }); return; }
    if (outcome === 'damaged') { res.status(409).json({ error: 'مخزن التالف للعرض واستقبال المرتجعات المسجلة على الفواتير فقط.', code: 'DAMAGED_READ_ONLY' }); return; }
    if (outcome === 'product_changed') { res.status(409).json({ error: 'بيانات الصنف اتغيرت. المشترى لم يُسجّل؛ حدّث الأرصدة وراجع الاسم والوحدة والعبوة.', code: 'PRODUCT_CHANGED' }); return; }
    res.status(outcome === 'replay' ? 200 : 201).json({
      ok: true, duplicate: outcome === 'replay', requestId: data.id,
      // The average before formatting, so the screen can show what the shelf now costs per unit.
      // Milli-piasters per unit → pounds: 200 EGP is 200 * 100 * 1000.
      averageUnitCost: average === null ? null : average / 100_000,
      total: total / 100,
    });
  });

  /**
   * A purchase that was recorded by mistake.
   *
   * The goods are taken back off the shelf and the document is fenced so a delayed retry cannot
   * recreate it. It is refused when the shelf no longer holds what the receipt brought in: the bags
   * were sold, and taking them out again would leave the balance negative and the sale's cost wrong.
   * Refused too when a batch was assigned against it, for the same reason.
   */
  router.post('/purchases/:id/cancel', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'إلغاء المشتريات للمكتب فقط.' }); return; }
    const parsed = cancelBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'اكتب سببًا واضحًا لإلغاء المشترى.', code: 'REASON_REQUIRED' }); return; }
    const purchaseId = String(req.params.id);
    const actor = res.locals.user;
    let outcome = 'ok' as 'ok' | 'missing' | 'already' | 'sold' | 'batched';
    try {
      store.transaction(() => {
        const purchase = store.get('SELECT * FROM purchase_receipts_v1 WHERE id=?', purchaseId) as Record<string, any> | undefined;
        // The fence is checked first on purpose: a cancelled purchase's own document still exists
        // (it is history), so asking «was this already cancelled?» after finding the row would report
        // the second click as a fresh cancellation and try to take the goods off the shelf twice.
        if (store.get('SELECT 1 FROM cancelled_purchases_v1 WHERE id=?', purchaseId)) { outcome = 'already'; return; }
        if (!purchase) { outcome = 'missing'; return; }
        if (store.get('SELECT 1 FROM stock_lot_takes_v1 t JOIN stock_lots_v1 l ON l.id=t.lot_id WHERE l.movement_id=?', purchaseId)) {
          outcome = 'batched'; throw new Error('CANCELLED');
        }
        const result = store.run('UPDATE warehouse_stock SET milli_qty=milli_qty-? WHERE warehouse_id=? AND product_id=? AND milli_qty>=?',
          Number(purchase.milli_qty), String(purchase.warehouse_id), String(purchase.product_id), Number(purchase.milli_qty));
        if (!Number((result as any)?.changes)) { outcome = 'sold'; return; }
        store.run('INSERT INTO cancelled_purchases_v1(id,actor_id,created_at) VALUES(?,?,?)', purchaseId, actor.id, Date.now());
        store.audit(actor.id, 'warehouse.purchase_cancelled', { purchaseId, reason: parsed.data.reason });
      });
    } catch (error) {
      if ((error as Error).message !== 'CANCELLED') throw error;
    }
    if (outcome === 'already') { res.json({ ok: true, duplicate: true, requestId: purchaseId }); return; }
    if (outcome === 'missing') { res.status(404).json({ error: 'المشترى غير موجود.', code: 'NOT_FOUND' }); return; }
    if (outcome === 'sold') { res.status(409).json({ error: 'الكمية اللي جت من المشترى اتصرفت. مينفعش يتلغى؛ سجّل مرتجع مورد بالكمية اللي لسه موجودة.', code: 'STOCK_SOLD' }); return; }
    if (outcome === 'batched') { res.status(409).json({ error: 'المشترى مربوط بتشغيلة، ووارد تكون اتصرفت منها. سجّل مرتجع مورد بدل الإلغاء.', code: 'LOT_ASSIGNED' }); return; }
    res.json({ ok: true, duplicate: false, requestId: purchaseId });
  });

  return router;
}
