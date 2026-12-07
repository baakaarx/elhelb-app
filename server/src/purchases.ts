import { Router } from 'express';
import { z } from 'zod';
import type { Store } from './db.js';
import { isCalendarDate } from './businessDate.js';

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

/**
 * What the shop still owes one supplier, in piasters.
 *
 * This is the arithmetic behind both `GET /suppliers` and the payment endpoint, and it lives in one
 * place on purpose: two formulas for one balance is how a payment screen and a list start
 * disagreeing by a credit note. Receipts, minus what was paid at purchase time, minus later
 * payments, minus returns.
 */
function supplierBalance(store: Store, supplier: string): number {
  const row = store.get(`SELECT
      COALESCE((SELECT SUM(r.unit_cost_piasters * r.milli_qty / 1000) FROM purchase_receipts_v1 r
        WHERE r.supplier=? AND NOT EXISTS(SELECT 1 FROM cancelled_purchases_v1 c WHERE c.id=r.id)),0)
      - COALESCE((SELECT SUM(r.paid_piasters) FROM purchase_receipts_v1 r
        WHERE r.supplier=? AND NOT EXISTS(SELECT 1 FROM cancelled_purchases_v1 c WHERE c.id=r.id)),0)
      - COALESCE((SELECT SUM(amount_piasters) FROM supplier_payments_v1 WHERE supplier=?),0)
      - COALESCE((SELECT SUM(v.amount_piasters) FROM supplier_return_values_v1 v
          JOIN supplier_returns_v1 r ON r.id=v.return_id WHERE r.supplier=?),0) AS owed`,
    supplier, supplier, supplier, supplier) as Record<string, any> | undefined;
  return Math.round(Number(row?.owed ?? 0));
}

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
  /**
   * The weighted average of the receipts that still count, or null when none do.
   *
   * Used after a cancellation, where «subtract the cancelled delivery from the running average» would
   * have to divide by a quantity that is no longer the one the average was built on. Recomputing from
   * the surviving receipts is the only answer that is true rather than approximately true — and the
   * running average exists precisely to be that number.
   *
   * `excludeId` is folded in rather than written twice so the caller cannot forget it.
   */
  const recomputeAverage = (productId: string, excludeId?: string) => {
    /*
     * Every receipt that still exists — not merely the one being cancelled.
     *
     * A cancelled delivery is not a cheaper source of goods, it is a delivery the shop says never
     * happened. Reading it back in would make the average of a product whose only purchase was
     * cancelled equal to that cancelled price: a number invented from a document that was voided.
     */
    const row = store.get(`SELECT SUM(r.unit_cost_piasters * r.milli_qty) AS weighted, SUM(r.milli_qty) AS qty
      FROM purchase_receipts_v1 r
      WHERE r.product_id=? AND r.id<>?
        AND NOT EXISTS(SELECT 1 FROM cancelled_purchases_v1 c WHERE c.id=r.id)`,
      productId, excludeId ?? '') as Record<string, any> | undefined;
    const qty = Number(row?.qty ?? 0);
    if (!row || qty <= 0) return null;
    /*
     * Three scales meet here, and getting one of them wrong is a silent 1000x error in every margin.
     *
     * `unit_cost_piasters` is whole piasters per unit. `milli_qty` is thousandths of a unit. Their
     * product divided by the quantity gives **piasters per unit** — but the column stores
     * **thousandths of a piaster per unit**, the same scale `purchases.ts` writes on a delivery. The
     * ×1000 is that difference, and `nextAverage` above produces the same scale from the other side.
     */
    return Math.round(Number(row.weighted) / qty * 1000);
  };

  /**
   * «المصروفات»: what the shop spent that was not stock.
   *
   * Gross profit is a margin, not a result. Rent, wages, diesel and the electric bill are as real as
   * a delivery, and a system that cannot hold them leaves the owner subtracting a bank statement
   * from a screen. Every row names the day the money went out — not the day it was typed — because a
   * bill paid on the 3rd for last month belongs to last month.
   */
  router.get('/expenses', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'المصروفات للمكتب فقط.' }); return; }
    const from = typeof req.query.from === 'string' ? req.query.from : '';
    const to = typeof req.query.to === 'string' ? req.query.to : '';
    // Shape and existence are different questions: `2026-02-30` matches the regex and is not a day.
    const validRangeDate = (value: string) => !value || (/^\d{4}-\d{2}-\d{2}$/.test(value) && isCalendarDate(value));
    if (!validRangeDate(from) || !validRangeDate(to) || (from && to && from > to)) {
      res.status(400).json({ error: 'اختار فترة صحيحة للمصروفات.', code: 'DATE_INVALID' }); return;
    }
    const rows = store.all(`SELECT id, category, amount_piasters AS amount, note, spent_on AS spentOn, method,
        actor_name AS actorName, created_at AS createdAt
      FROM expenses_v1 WHERE (?='' OR spent_on>=?) AND (?='' OR spent_on<=?)
      ORDER BY spent_on DESC, created_at DESC LIMIT 500`, from, from, to, to) as Array<Record<string, any>>;
    const byCategory = store.all(`SELECT category, SUM(amount_piasters) AS total FROM expenses_v1
      WHERE (?='' OR spent_on>=?) AND (?='' OR spent_on<=?) GROUP BY category`, from, from, to, to) as Array<Record<string, any>>;
    const total = byCategory.reduce((sum, row) => sum + Number(row.total), 0);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      from: from || null, to: to || null, total: total / 100,
      categories: byCategory.map(row => ({ category: String(row.category), total: Number(row.total) / 100 })),
      expenses: rows.map(row => ({
        id: String(row.id), category: String(row.category), amount: Number(row.amount) / 100,
        note: String(row.note ?? ''), spentOn: String(row.spentOn),
        method: row.method === null ? null : String(row.method),
        actorName: String(row.actorName), createdAt: Number(row.createdAt),
      })),
    });
  });

  router.post('/expenses', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'تسجيل المصروفات للمكتب فقط.' }); return; }
    const parsed = z.object({
      id,
      category: z.enum(['rent', 'wages', 'transport', 'utilities', 'maintenance', 'other']),
      amount: money,
      // A day, not a timestamp: the office decides which month the money belongs to.
      spentOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'اختار تاريخ المصروف.').refine(isCalendarDate, 'التاريخ غير موجود في التقويم.'),
      note: z.string().trim().max(500).default(''),
      method: z.enum(['cash', 'transfer', 'cheque']).nullish(),
    }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'راجع بيانات المصروف.', code: 'EXPENSE_INVALID' }); return; }
    const data = parsed.data;
    const amount = piasters(data.amount);
    if (amount === null || amount < 1) { res.status(400).json({ error: 'المبلغ لازم يكون أكبر من صفر، بقرشين بعد العلامة العشرية.', code: 'AMOUNT_INVALID' }); return; }
    // A future date is not a mistake worth blocking on for a day or two (the office may type ahead),
    // but a year away is a typo that moves a number into a period nobody is looking at.
    const today = new Date().toISOString().slice(0, 10);
    if (data.spentOn > today) {
      const ahead = Date.parse(`${data.spentOn}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`);
      if (ahead > 7 * 86400000) { res.status(400).json({ error: 'تاريخ المصروف بعيد في المستقبل؛ راجع السنة.', code: 'DATE_FUTURE' }); return; }
    }
    const actor = res.locals.user;
    let outcome = 'ok' as 'ok' | 'replay' | 'conflict';
    try {
      store.transaction(() => {
        const previous = store.get('SELECT actor_id, request_json FROM expenses_v1 WHERE id=?', data.id);
        if (previous) {
          outcome = String(previous.actor_id) === actor.id && String(previous.request_json ?? '') === JSON.stringify(data) ? 'replay' : 'conflict';
          return;
        }
        store.run(`INSERT INTO expenses_v1(id,category,amount_piasters,note,spent_on,method,request_json,actor_id,actor_name,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?)`,
          data.id, data.category, amount, data.note, data.spentOn, data.method ?? null, JSON.stringify(data), actor.id, actor.name, Date.now());
        store.audit(actor.id, 'office.expense', { expenseId: data.id, category: data.category, amount: data.amount, spentOn: data.spentOn });
      });
    } catch (error) {
      if ((error as Error).message.includes('SQLITE_CONSTRAINT')) { res.status(400).json({ error: 'بيانات المصروف غير صحيحة.', code: 'EXPENSE_INVALID' }); return; }
      throw error;
    }
    if (outcome === 'conflict') { res.status(409).json({ error: 'معرّف المصروف مستخدم لعملية مختلفة.', code: 'REQUEST_CONFLICT' }); return; }
    res.status(outcome === 'replay' ? 200 : 201).json({ ok: true, duplicate: outcome === 'replay', requestId: data.id });
  });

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
        // The screen has to be able to strike the row through. It was selected and then dropped
        // here, so every client believed a cancelled delivery was a live one.
        cancelled: Number(row.cancelled) > 0,
      })),
    });
  });

  /** What one supplier is owed: purchases minus everything paid against them, receipt or later. */
  router.get('/suppliers', (_req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'المشتريات للمكتب فقط.' }); return; }
    // Both terms are in piasters here: the line value is cost times quantity, and the quantity is
    // stored in thousandths of a unit, so the thousandths come back out in the same division.
    /*
     * Both sides of a supplier's account, from the two tables that hold them.
     *
     * The paid amount is «paid at the counter on the receipt» plus «paid later», because a shop buys
     * on credit and settles at the end of the month. Summing only the first would leave a supplier
     * who has been paid in full still showing a balance — the exact number an owner acts on.
     */
    const rows = store.all(`SELECT p.supplier AS supplier,
        SUM(COALESCE(p.unit_cost_piasters,0) * p.milli_qty / 1000) AS totalPiasters,
        SUM(p.paid_piasters) AS paidPiasters,
        (SELECT COALESCE(SUM(sp.amount_piasters),0) FROM supplier_payments_v1 sp WHERE sp.supplier=p.supplier) AS laterPiasters,
        COUNT(*) AS receipts,
        (SELECT MAX(sp.created_at) FROM supplier_payments_v1 sp WHERE sp.supplier=p.supplier) AS lastPaidAt,
        -- Goods sent back are a credit against the same account: the crate was paid for on the
        -- receipt and then returned, so counting the delivery and not the return overstates the debt.
        (SELECT COALESCE(SUM(v.amount_piasters),0) FROM supplier_return_values_v1 v
          JOIN supplier_returns_v1 r ON r.id=v.return_id WHERE r.supplier=p.supplier) AS creditedPiasters,
        (SELECT COUNT(*) FROM supplier_returns_v1 r WHERE r.supplier=p.supplier
          AND NOT EXISTS(SELECT 1 FROM supplier_return_values_v1 v WHERE v.return_id=r.id)) AS unpricedReturns
      FROM purchase_receipts_v1 p
      WHERE NOT EXISTS(SELECT 1 FROM cancelled_purchases_v1 c WHERE c.id=p.id)
      GROUP BY p.supplier ORDER BY totalPiasters DESC`) as Array<Record<string, any>>;
    res.json({
      suppliers: rows.map(row => {
        const total = Math.round(Number(row.totalPiasters));
        const paid = Number(row.paidPiasters) + Number(row.laterPiasters);
        return {
          supplier: String(row.supplier),
          total: total / 100,
          paid: paid / 100,
          // Positive means the shop owes the supplier. The route caps `paid` at the receipt total, so
          // this cannot go negative through it — and it is not clamped here either, because a
          // hand-entered row that does not balance must be visible, not hidden behind a zero.
          // Purchases minus what was paid minus what went back. Never clamped to zero: a supplier who
          // is owed more than the account says must be visible, not hidden.
          credited: Number(row.creditedPiasters) / 100,
          owed: (total - paid - Number(row.creditedPiasters)) / 100,
          receipts: Number(row.receipts),
          lastPaidAt: row.lastPaidAt === null ? null : Number(row.lastPaidAt),
          // Returns whose product had no recorded cost: the balance above does not subtract them,
          // and the screen has to say so rather than presenting a number that is quietly too high.
          unpricedReturns: Number(row.unpricedReturns),
        };
      }),
    });
  });

  /**
   * A payment to a supplier, against the whole account rather than one receipt.
   *
   * Shops settle a month's deliveries with one cheque. Forcing the payment onto a named receipt
   * would make the office invent an allocation that does not exist, and getting it wrong would leave
   * one invoice looking unpaid and another overpaid. The balance is computed, never stored, so the
   * two cannot drift apart.
   *
   * It is refused when it exceeds what is owed: paying more than the account says is a typo, and a
   * negative balance would quietly reduce the next supplier's debt in a total.
   */
  router.post('/supplier-payments', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'دفعات الموردين للمكتب فقط.' }); return; }
    const parsed = z.object({
      id,
      supplier,
      amount: money,
      method: z.enum(['cash', 'transfer', 'cheque']).nullish(),
      note: z.string().trim().max(500).default(''),
    }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'راجع دفعة المورد: المورد والمبلغ.', code: 'PAYMENT_INVALID' }); return; }
    const data = parsed.data;
    const amount = piasters(data.amount);
    if (amount === null || amount < 1) { res.status(400).json({ error: 'المبلغ لازم يكون أكبر من صفر، بقرشين بعد العلامة العشرية.', code: 'AMOUNT_INVALID' }); return; }
    const actor = res.locals.user;
    const request = JSON.stringify(data);
    let outcome = 'ok' as 'ok' | 'replay' | 'conflict' | 'unknown_supplier' | 'overpaid';
    let owed = 0;
    try {
      store.transaction(() => {
        const previous = store.get('SELECT actor_id, request_json FROM supplier_payments_v1 WHERE id=?', data.id);
        if (previous) {
          /*
           * A retried request reports the balance this payment left behind, not zero.
           *
           * The early return used to skip the arithmetic below entirely, so `owed` kept its
           * initial 0 and a replayed payment answered `{duplicate: true, owed: 0}` while the
           * supplier still had 700 pounds outstanding. The screen reads `owed` to tell the clerk
           * what is left; a phone that retried on a dropped connection would show the supplier
           * settled. The balance is computed for the replay too — it costs one query, and it is
           * the same query the first call ran.
           */
          if (String(previous.actor_id) === actor.id && String(previous.request_json ?? '') === request) {
            outcome = 'replay';
            owed = supplierBalance(store, data.supplier);
          } else {
            outcome = 'conflict';
          }
          return;
        }
        const current = supplierBalance(store, data.supplier);
        owed = current;
        // A supplier with no purchases is not a supplier this system knows; paying them here would
        // create a negative balance under a name nobody can reconcile.
        if (!store.get(`SELECT 1 FROM purchase_receipts_v1 r WHERE r.supplier=?
            AND NOT EXISTS(SELECT 1 FROM cancelled_purchases_v1 c WHERE c.id=r.id) LIMIT 1`, data.supplier)) { outcome = 'unknown_supplier'; return; }
        if (amount > current) { outcome = 'overpaid'; return; }
        store.run(`INSERT INTO supplier_payments_v1(id,supplier,amount_piasters,method,note,request_json,actor_id,actor_name,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`,
          data.id, data.supplier, amount, data.method ?? null, data.note, request, actor.id, actor.name, Date.now());
        store.audit(actor.id, 'warehouse.supplier_payment', { paymentId: data.id, supplier: data.supplier, amount: data.amount });
        owed = current - amount;
      });
    } catch (error) {
      const message = (error as Error).message;
      if (message.includes('SQLITE_CONSTRAINT')) { res.status(400).json({ error: 'بيانات الدفعة غير صحيحة.', code: 'PAYMENT_INVALID' }); return; }
      throw error;
    }
    if (outcome === 'conflict') { res.status(409).json({ error: 'معرّف الدفعة مستخدم لعملية مختلفة.', code: 'REQUEST_CONFLICT' }); return; }
    if (outcome === 'unknown_supplier') { res.status(400).json({ error: 'المورد ده مالوش مشتريات مسجلة.', code: 'UNKNOWN_SUPPLIER' }); return; }
    if (outcome === 'overpaid') {
      res.status(409).json({ error: `المبلغ أكبر من المتبقي للمورد (${(owed / 100).toLocaleString('ar-EG')} ج.م).`, code: 'OVERPAID' });
      return;
    }
    res.status(outcome === 'replay' ? 200 : 201).json({ ok: true, duplicate: outcome === 'replay', requestId: data.id, owed: owed / 100 });
  });

  /** The payment history, newest first, so an owner can reconcile a statement. */
  router.get('/supplier-payments', (req, res) => {
    if (!isAdmin(res)) { res.status(403).json({ error: 'دفعات الموردين للمكتب فقط.' }); return; }
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const rows = store.all(`SELECT id, supplier, amount_piasters AS amount, method, note, actor_name AS actorName, created_at AS createdAt
      FROM supplier_payments_v1 ORDER BY created_at DESC, rowid DESC LIMIT ?`, limit) as Array<Record<string, any>>;
    res.json({ payments: rows.map(row => ({
      id: String(row.id), supplier: String(row.supplier), amount: Number(row.amount) / 100,
      method: row.method === null ? null : String(row.method), note: String(row.note ?? ''),
      actorName: String(row.actorName), createdAt: Number(row.createdAt),
    })) });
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
        /*
         * The average the goods were carried at has to move too.
         *
         * Taking the quantity off the shelf and leaving the cost behind is the quiet version of the
         * bug: every later invoice would be costed at a price that includes a delivery the shop has
         * said never happened, and the margin would be understated with no visible cause.
         */
        store.run('UPDATE products SET avg_cost_milli_piasters=? WHERE id=?',
          recomputeAverage(String(purchase.product_id), purchaseId), String(purchase.product_id));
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
