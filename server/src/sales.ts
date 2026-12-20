import { Router } from 'express';
import type { Request } from 'express';
import { hasDecimalPrecision } from './decimal.js';
import { foldSearch, searchColumn } from './search.js';
import { createHash, randomUUID } from 'node:crypto';
import { invoicePdf, salesPeriodPdf } from './invoicePdf.js';
import { salesPeriodReport, salesPeriodXlsx } from './salesPeriodReport.js';
import { XLSX_CONTENT_TYPE } from './xlsx.js';
import { z } from 'zod';
import type { Store } from './db.js';
import { officeToday } from './businessDate.js';
import { dayBounds } from './geo.js';
import { assertPaymentAllowed, customerBalancePiasters } from './paymentCeiling.js';
import { lotsFor, takeFromLot } from './stockLots.js';
import { recordInventoryLoss } from './inventoryLoss.js';

const id = z.uuid();
const entityId = z.string().trim().min(1).max(64);
const money = z.number().finite().nonnegative().max(1_000_000_000);
const quantity = z.number().finite().positive().max(100_000);
const cents = (n: number) => Math.round(n * 100);
const milli = (n: number) => Math.round(n * 1000);
const exact = (n: number, scale: number) => hasDecimalPrecision(n, scale === 100 ? 2 : 3);
const OPTIONS_PAGE_SIZE = 50;
/**
 * Give a returned quantity back to the batches the invoice took it from, in reverse order of
 * consumption. A return that went back to a different batch would inflate one lot's remaining count
 * and leave the true one short — and the lot that was actually recalled would show as empty.
 *
 * A line sold before batches existed has no takes to give back, so the goods return to the shelf with
 * no batch, exactly as they left. That is not a guess: it is the same answer the sale gave.
 */
function returnToBatches(store: Store, saleId: string, lineId: string, milliQty: number): void {
  const line = store.get('SELECT product_id AS productId FROM office_sales_lines_v1 WHERE id=?', lineId) as { productId: string } | undefined;
  if (!line) return;
  const takes = store.all(`SELECT t.lot_id AS lotId,t.milli_qty AS q FROM stock_lot_takes_v1 t
    JOIN stock_lots_v1 lot ON lot.id=t.lot_id
    WHERE t.sale_id=? AND lot.product_id=? AND t.milli_qty>0
    ORDER BY t.created_at DESC, t.rowid DESC`, saleId, line.productId) as Array<{ lotId: string; q: number }>;
  if (takes.length === 0) return;
  let remaining = milliQty;
  for (const take of takes) {
    if (remaining <= 0) break;
    const give = Math.min(Number(take.q), remaining);
    // Takes are per sale and lot; a second correction on the same invoice reduces the same row.
    store.run('UPDATE stock_lot_takes_v1 SET milli_qty=milli_qty-? WHERE sale_id=? AND lot_id=? AND milli_qty>=?', give, saleId, take.lotId, give);
    remaining -= give;
  }
}

/**
 * Consume batches oldest-expiry-first for one invoice line, and record the takes so a lot's
 * remaining quantity is a subtraction rather than a guess.
 *
 * Four answers, and the honest ones are the point:
 *   - the warehouse has no recorded batches for the item: nothing is consumed, the sale proceeds.
 *     That is the whole catalogue as it stood before this feature existed.
 *   - batches cover the line: they are consumed oldest first, expired ones included only to be
 *     refused — see `expired` below.
 *   - the line would have to draw on an expired batch: refused with LOT_EXPIRED. Selling past the
 *     date is the one mistake a storekeeper is never allowed to make quietly.
 *   - the batches cover only part of the line: refused with LOT_SHORT, because assigning the rest to
 *     an arbitrary batch turns «من أي تشغيلة؟» into a guess.
 *
 * `today` is the office's calendar date, passed in so the deadline is the operator's midnight.
 */
function takeBatches(store: Store, saleId: string, warehouseId: string, productId: string, milliQty: number, today: string): 'ok' | 'short' | 'expired' {
  const lots = lotsFor(store, warehouseId, productId);
  // No recorded batches at all: the item predates the feature, and the invoice is none of its
  // business. This is what keeps every existing invoice working.
  if (lots.length === 0) return 'ok';
  let remaining = milliQty;
  for (const lot of lots) {
    if (remaining <= 0) break;
    // Expired stock is not medicine for «الرصيد كفاية»: it is still on the shelf only because nobody
    // has written it off yet. Refusing here is what makes the expiry date mean something.
    if (lot.expiresOn !== null && lot.expiresOn < today) return 'expired';
    const take = Math.min(lot.left, remaining);
    // The lot cannot shrink between the read and the write: both run inside the sale's transaction,
    // and takeFromLot refuses rather than writing a take larger than the shelf holds.
    if (!takeFromLot(store, saleId, lot.id, take)) return 'short';
    remaining -= take;
  }
  return remaining <= 0 ? 'ok' : 'short';
}

const bodySale = z.object({ id, customerId:entityId, warehouseId:entityId, orderId:entityId.optional(), repId:entityId.nullable().optional(), paid:money,
  lines:z.array(z.object({productId:entityId,qty:quantity,price:money,productSnapshot:z.object({name:z.string(),unit:z.string(),unitSize:z.string()}).strict().optional()}).strict()).max(100).default([]) }).strict();
/**
 * How the money arrived, and — for a customer with nothing due — whether it is an advance.
 *
 * The method is optional and defaults to null: every receipt already recorded, and every pending
 * request sitting in an office tab, was written without one, and their stored request JSON is what
 * makes a retry idempotent. Adding a required field would make every one of those replays a 409.
 *
 * `advance` is the only way past «the payment cannot exceed what he owes»: paying before delivery
 * is a real thing in this trade, and once it is recorded the balance goes negative, which the
 * overview already reads as a credit in the customer's favour.
 *
 * An advance is not a licence to write any number. It is capped at what the customer could
 * plausibly be paying for: what he already owes plus the value of the orders the field has sent and
 * the office has not billed yet. Without that cap a mistyped «٥٠٠٠» on a «٥٠» order becomes a credit
 * of 4,950 that nobody notices until the next statement, and the money was never real.
 */
const PAYMENT_METHODS = ['cash','transfer','cheque'] as const;
const bodyEntry = z.object({id,customerId:entityId,amount:money,method:z.enum(PAYMENT_METHODS).nullish(),advance:z.boolean().optional(),
  /**
   * «I know this is above the ceiling and I accept it.»
   *
   * The ceiling is a threshold, not a wall: the money may already be in the engineer's hand, and
   * refusing it leaves it unrecorded — the worst of both outcomes. The first attempt is refused with
   * the figures so the operator can look, and only a second, deliberate send carries this flag. The
   * decision goes into the audit log with the amount and the ceiling.
   */
  confirmExcess:z.boolean().optional()}).strict();
/**
 * How far ahead of «what he actually owes» an advance may go: ten thousand pounds of standing
 * allowance, on top of his balance and his unbilled orders.
 *
 * The number is deliberately far above a normal deposit and far below the billion the schema used to
 * allow. A separate constant, not a rule buried in the route, because it is a business decision the
 * office may want to revisit — and because the refusal names it, so the person who typed 50000 by
 * mistake sees what the machine expected.
 */

/**
 * A debt correction names the amount it changes, in piasters, signed: a typo of 5000 that should
 * have been 500 is `-450000`. The sign is the whole point, so the amount carries it instead of
 * two fields that a caller could set at once.
 */
const openingCorrectionBody=z.object({id,reason:z.string().trim().min(5).max(500),balancePiasters:z.number().int().safe(),revision:z.number().int().nonnegative(),
  amountPiasters:z.number().int().refine(value=>value!==0,{message:'اكتب فرق المديونية.'})}).strict();

/**
 * A correction carries *how much is being taken off*, not what the line becomes.
 *
 * `correctedMilli` of `3000` on a line of `10000` means three units came back, leaving seven —
 * not «the invoice is now three units». It is applied as `corrected = line.corrected + 3000` and
 * refused with `QUANTITY` once the running total passes the line's own quantity, so corrections
 * are additive and each one only has to describe itself.
 *
 * The distinction is easy to read backwards, and reading it backwards is silent: a caller who
 * sent the remaining quantity would see a smaller refund than intended — `7000` off a line of
 * `10000` leaves `3000` on the invoice where `7000` was meant, and nothing errors. It was written
 * the other way round in a review of this file before this paragraph existed.
 */
const correctionBody=z.object({id,reason:z.string().trim().min(5).max(500),balancePiasters:z.number().int().safe(),revision:z.number().int().nonnegative(),
  lines:z.array(z.object({lineId:entityId,correctedMilli:z.number().int().nonnegative().max(100_000_000),returnedMilli:z.number().int().nonnegative().max(100_000_000),damagedMilli:z.number().int().nonnegative().max(100_000_000).optional(),stockKind:z.enum(['returned','error']).nullable()}).strict()).max(100),
  cash:z.object({kind:z.enum(['error','refund']),amountPiasters:z.number().int().positive().max(100_000_000_000)}).strict().nullable()}).strict();

/** Office-only confirmed sales; a priced order is not itself a sale or a payment. */


/**
 * A failure caught inside a route, written to the incident log.
 *
 * Three exports here — the period report and the invoice PDF — build a document and catch their own
 * failure to answer 500. The global error handler never sees them, so `console.error` was the only
 * trace: it reaches `journald`, which rotates itself in weeks, and not the file the operator reads.
 * Optional so the existing tests and scripts that build this router do not have to supply it.
 */
export type RecordRouteError = (req: Request, error: unknown, status: number) => void;

export function createSalesRouter(store: Store, timezone:string, onOrderSold:(orderId:string)=>void = ()=>{}, recordError: RecordRouteError = ()=>{}) {
  const router = Router();
  // Full office authorization is applied by the parent router. Every export is generated from
  // the same confirmed-sales calculation, and never returns a silently truncated report.
  for(const format of ['json','xlsx','pdf'] as const) router.get(format==='json'?'/period-report':`/period-report.${format}`,async(req,res)=>{
    if(typeof req.query.period!=='string'){res.status(400).json({error:'اختار شهرًا أو سنة صحيحة.'});return;}
    try{
      const data=salesPeriodReport(store,timezone,req.query.period);
      res.setHeader('Cache-Control','private, no-store');
      if(format==='json'){res.json(data);return;}
      if(format==='pdf'&&(data.items.length>5000||data.reps.length>5000)){res.status(413).json({error:'التقرير كبير جدًا لملف PDF؛ اختار شهرًا بدل السنة أو تواصل مع المسؤول.'});return;}
      const bytes=format==='xlsx'?salesPeriodXlsx(data):await salesPeriodPdf(data);
      res.setHeader('Content-Type',format==='xlsx'?XLSX_CONTENT_TYPE:'application/pdf');
      res.setHeader('Content-Disposition',`attachment; filename="elhelb-sales-${data.period}.${format}"`);
      res.setHeader('Content-Length',String(bytes.length));res.send(bytes);
    }catch(error){
      const status=(error as {statusCode?:number}).statusCode;
      if(status===400||status===413){res.status(status).json({error:(error as Error).message});return;}
      recordError(req,error,500);console.error('[sales period export]',error);res.status(500).json({error:'تعذر إنشاء تقرير المبيعات. حاول مرة أخرى.'});
    }
  });
  const warehouseHasUpdatedAt = store.hasColumn('warehouses', 'updated_at');
  // Called only within the correction transaction; never reclassify an existing real warehouse.
  const damagedWarehouse = (now: number): string => {
    const existing = store.get('SELECT warehouse_id FROM damaged_warehouse_v1 WHERE singleton=1');
    if (existing) return String(existing.warehouse_id);
    const warehouseId = randomUUID();
    const base = 'مخزن المرتجعات التالفة';
    let warehouseName = base, suffix = 2;
    while (store.get('SELECT 1 FROM warehouses WHERE name=? COLLATE NOCASE', warehouseName)) warehouseName = `${base} (${suffix++})`;
    if (warehouseHasUpdatedAt) store.run('INSERT INTO warehouses(id,name,created_at,updated_at) VALUES(?,?,?,?)',warehouseId,warehouseName,now,now);
    else store.run('INSERT INTO warehouses(id,name,created_at) VALUES(?,?,?)',warehouseId,warehouseName,now);
    store.run('INSERT INTO damaged_warehouse_v1(singleton,warehouse_id) VALUES(1,?)',warehouseId);
    return warehouseId;
  };
  /**
   * «What he owes» — one definition, imported.
   *
   * This was a second copy of the same six terms, and `/overview` a third one written as a CTE. A
   * balance that drifts in one of them prints two different figures on two screens, and the ceiling
   * would be measuring a number the statement never shows. `paymentCeiling.ts` owns the arithmetic now
   * and every caller goes through it.
   */
  const balance = (customerId: string): number => customerBalancePiasters(store, customerId);
  const duplicate = (table:'office_sales_v1'|'office_receipts_v1'|'office_debts_v1'|'office_corrections_v1'|'office_debt_corrections_v1', entryId:string, payload:string, userId:string) => {
    const old = store.get(`SELECT actor_id,request_json FROM ${table} WHERE id=?`,entryId);
    if (!old) return 0;
    return old.actor_id === userId && old.request_json === payload ? 1 : -1;
  };
  const fail = (code:string) => {
    const errors:Record<string,string> = {
      CUSTOMER:'اختار عميل شغال من القائمة.', WAREHOUSE:'اختار مخزن صحيح.', ORDER:'الطلبية مش مرسلة للمكتب أو تخص عميل تاني.', ORDER_LINES:'اختار أصناف من الطلبية واكتب الكمية الفعلية وسعر المكتب.',
      ORDER_SOLD:'الطلبية دي اتسجّلت لها فاتورة قبل كده.',
      ORDER_CANCELLED:'الطلبية دي اتلغت في المكتب. لو العميل رجع في كلامه تاني، اعمل طلبية جديدة — مش فاتورة على طلبية ملغية.', REP:'المهندس المختار غير موجود أو موقوف.', ORDER_TOTAL:'الطلبية القديمة فيها اختلاف في الإجمالي. افتحها من شاشة الفاتورة وراجع الكميات والأسعار.', PRODUCT:'الصنف غير موجود أو موقوف.',
      DUPLICATE_PRODUCT:'اختار كل صنف مرة واحدة.', PRECISION:'الكمية تقبل ٣ أرقام عشرية والسعر رقمين عشريين.',
      PRODUCT_CHANGED:'بيانات الصنف اتغيرت. الفاتورة لم تُسجّل؛ حدّث البيانات وراجعها قبل البيع.',
      ORDER_PRODUCT_CHANGED:'وحدة أو عبوة صنف في الطلبية تختلف عن الصنف الحالي في المخزن. الفاتورة لم تُسجّل؛ راجع المكتب قبل البيع.',
      NO_OPENING:'خلّي المخازن تسجّل الرصيد الافتتاحي للصنف الأول.', SHORT:'الكمية المطلوبة أكبر من رصيد المخزن.',
      LOT_SHORT:'الكمية المطلوبة أكبر من التشغيلات المسجلة لهذا الصنف؛ راجع أرقام التشغيلات أو استلم الكمية أولًا.',
      LOT_EXPIRED:'فيه كمية منتهية الصلاحية هي اللي هتتخصم؛ اسحب المنتهي من المخزن الأول (جرد أو تالف) قبل البيع.',
      PAID:'المبلغ المدفوع أكبر من إجمالي الفاتورة.', BIG:'إجمالي الفاتورة أكبر من المسموح.',
      OPENING:'المديونية القديمة للعميل اتسجلت قبل كده.', PAYMENT:'الدفعة أكبر من المبلغ المتبقي على العميل.',
    };
    return errors[code] || 'تعذر تسجيل العملية.';
  };
  const optionPage = (list:string, query:string, offset:number, limit=OPTIONS_PAGE_SIZE) => {
    const needle=foldSearch(query);
    if(list==='customers'||list==='statementCustomers'){
      const active=list==='customers';
      const condition=active?'c.active=1':'1=1';
      const search=`(instr(${searchColumn('c.name')},?)>0 OR instr(${searchColumn('c.phone')},?)>0 OR instr(${searchColumn('c.id')},?)>0)`;
      const where=`${condition} AND (?='' OR ${search})`;
      // One array for both branches: the two used to be written out separately and were identical,
      // which reads like a difference that matters and invites someone to «restore» it.
      const args=[needle,needle,needle,needle];
      const total=Number(store.get(`SELECT COUNT(*) AS n FROM customers c WHERE ${where}`,...args)?.n||0);
      const rows=active
        ?store.all(`SELECT c.id,c.name,c.phone,c.price_tier_id AS priceTierId,EXISTS(SELECT 1 FROM office_debts_v1 d WHERE d.customer_id=c.id) AS hasOpening FROM customers c WHERE ${where} ORDER BY c.name COLLATE NOCASE,c.id LIMIT ? OFFSET ?`,...args,limit,offset)
        :store.all(`SELECT c.id,c.name,c.phone,c.active FROM customers c WHERE ${where} ORDER BY c.name COLLATE NOCASE,c.id LIMIT ? OFFSET ?`,...args,limit,offset);
      return {items:rows,total};
    }
    if(list==='products'){
      const where=`active=1 AND (?='' OR instr(${searchColumn('name')},?)>0 OR instr(${searchColumn('unit')},?)>0 OR instr(${searchColumn('unit_size')},?)>0 OR instr(${searchColumn('id')},?)>0)`;
      const args=[needle,needle,needle,needle,needle];
      const total=Number(store.get(`SELECT COUNT(*) AS n FROM products WHERE ${where}`,...args)?.n||0);
      const items=store.all(`SELECT id,name,unit,unit_size AS unitSize FROM products WHERE ${where} ORDER BY name COLLATE NOCASE,id LIMIT ? OFFSET ?`,...args,limit,offset);
      return {items,total};
    }
    if(list==='warehouses'){
      const where=`id NOT IN (SELECT warehouse_id FROM damaged_warehouse_v1) AND (?='' OR instr(${searchColumn('name')},?)>0 OR instr(${searchColumn('id')},?)>0)`;
      const args=[needle,needle,needle];
      const total=Number(store.get(`SELECT COUNT(*) AS n FROM warehouses WHERE ${where}`,...args)?.n||0);
      const items=store.all(`SELECT id,name FROM warehouses WHERE ${where} ORDER BY name COLLATE NOCASE,id LIMIT ? OFFSET ?`,...args,limit,offset);
      return {items,total};
    }
    if(list==='reps'){
      const where=`role='rep' AND active=1 AND (?='' OR instr(${searchColumn('name')},?)>0 OR instr(${searchColumn('region')},?)>0 OR instr(${searchColumn('id')},?)>0)`;
      const args=[needle,needle,needle,needle];
      const total=Number(store.get(`SELECT COUNT(*) AS n FROM users WHERE ${where}`,...args)?.n||0);
      const items=store.all(`SELECT id,name,region FROM users WHERE ${where} ORDER BY name COLLATE NOCASE,id LIMIT ? OFFSET ?`,...args,limit,offset);
      return {items,total};
    }
    if(list==='orders'){
      const match=`(?='' OR instr(${searchColumn('c.name')},?)>0 OR instr(${searchColumn('COALESCE(u.name,o.rep_name_snapshot)')},?)>0 OR instr(${searchColumn('o.id')},?)>0 OR instr(${searchColumn('o.customer_id')},?)>0 OR instr(${searchColumn('o.recommendation')},?)>0)`;
      const where=`o.status IN ('sent','priced') AND c.active=1 AND NOT EXISTS (SELECT 1 FROM office_sales_v1 s WHERE s.order_id=o.id) AND ${match}`;
      const args=[needle,needle,needle,needle,needle,needle];
      const total=Number(store.get(`SELECT COUNT(*) AS n FROM orders o JOIN customers c ON c.id=o.customer_id LEFT JOIN users u ON u.id=o.user_id WHERE ${where}`,...args)?.n||0);
      const orders=store.all(`SELECT o.id,o.customer_id AS customerId,c.name AS customerName,c.price_tier_id AS priceTierId,o.status,o.notes,o.recommendation,o.total,o.sent_at AS sentAt,o.priced_at AS pricedAt,COALESCE(u.name,o.rep_name_snapshot) AS repName
        FROM orders o JOIN customers c ON c.id=o.customer_id LEFT JOIN users u ON u.id=o.user_id WHERE ${where} ORDER BY o.sent_at,o.id LIMIT ? OFFSET ?`,...args,limit,offset) as Array<Record<string,any>>;
      if(!orders.length)return {items:[],total};
      const orderIds=orders.map(order=>String(order.id));
      const placeholders=orderIds.map(()=>'?').join(',');
      const lines=store.all(`SELECT order_id AS orderId,product_id AS productId,product_name AS name,unit,unit_size AS unitSize,qty,price,notes FROM order_lines WHERE order_id IN (${placeholders}) ORDER BY order_id,position`,...orderIds);
      const linesByOrder=new Map<string,typeof lines>();
      for(const line of lines){const key=String(line.orderId);const group=linesByOrder.get(key)||[];group.push(line);linesByOrder.set(key,group);}
      return {items:orders.map(order=>({...order,lines:linesByOrder.get(String(order.id))||[]})),total};
    }
    throw new Error('unknown sales option list');
  };
  router.get('/options/:list', (req,res) => {
    const list=String(req.params.list);
    if(!['customers','statementCustomers','products','warehouses','reps','orders'].includes(list)){res.status(404).json({error:'القائمة غير موجودة.'});return;}
    const query=typeof req.query.q==='string'?req.query.q:'';
    const offset=Number(req.query.offset??0),limit=Number(req.query.limit??OPTIONS_PAGE_SIZE);
    if(query.length>120||!Number.isSafeInteger(offset)||offset<0||offset>10000000||!Number.isSafeInteger(limit)||limit<1||limit>OPTIONS_PAGE_SIZE){res.status(400).json({error:'راجع صفحة الاختيارات.'});return;}
    const page=optionPage(list,query,offset,limit);
    res.setHeader('Cache-Control','private, no-store');
    res.json({...page,offset,limit,hasMore:offset+page.items.length<page.total});
  });
  router.get('/options', (_req,res) => {
    const customers=optionPage('customers','',0).items;
    const statementCustomers=optionPage('statementCustomers','',0).items;
    const products=optionPage('products','',0).items;
    const orders=optionPage('orders','',0).items;
    const warehouses=optionPage('warehouses','',0).items;
    const reps=optionPage('reps','',0).items;
    const prices=store.all('SELECT product_id AS productId,tier_id AS tierId,price FROM product_prices');
    const tiers=store.all('SELECT id,name,active FROM price_tiers ORDER BY position,name COLLATE NOCASE');
    res.setHeader('Cache-Control','private, no-store');
    res.json({customers,statementCustomers,products,warehouses,reps,prices,tiers,orders});
  });
  // Ranking is computed across the full company book before search/pagination. Ties share a
  // class, zero-value customers remain unclassified, and all arithmetic stays in piasters.
  const customerRankCte = `WITH totals AS (
    SELECT customer_id, SUM(total_piasters) AS amount FROM office_sales_net_v1 GROUP BY customer_id
  ), buyers AS (
    SELECT customer_id, amount, RANK() OVER (ORDER BY amount DESC) AS position,
      COUNT(*) OVER () AS buyer_count FROM totals WHERE amount > 0
  ), invoice_counts AS (
    SELECT customer_id, COUNT(*) AS n FROM office_sales_v1 GROUP BY customer_id
  ), customer_ranks AS (
    SELECT c.id,c.name,c.phone,c.active,COALESCE(t.amount,0) AS amount,
      COALESCE(ic.n,0) AS invoice_count,b.position,b.buyer_count
    FROM customers c LEFT JOIN totals t ON t.customer_id=c.id
      LEFT JOIN buyers b ON b.customer_id=c.id LEFT JOIN invoice_counts ic ON ic.customer_id=c.id
  )`;
  const shapeCustomerRank = (row: Record<string, any>) => ({
    id: String(row.id), name: String(row.name), phone: String(row.phone || ''), active: !!row.active,
    purchases: Number(row.amount)/100, invoiceCount: Number(row.invoice_count),
    rank: row.position === null ? null : Number(row.position),
    category: row.position === null ? null : ['A','B','C','D'][Math.min(3, Math.floor((Number(row.position)-1)*4/Number(row.buyer_count)))],
  });
  router.get('/customer-ranking', (req,res) => {
    const query = typeof req.query.q === 'string' ? foldSearch(req.query.q.slice(0,120)) : '';
    const offset = Number(req.query.offset ?? 0), limit = 20;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000000) { res.status(400).json({error:'راجع صفحة العملاء.'}); return; }
    const match = `WHERE (?='' OR instr(${searchColumn('name')},?)>0 OR instr(${searchColumn('phone')},?)>0)`;
    const args = [query,query,query];
    const count = Number(store.get(`SELECT COUNT(*) AS n FROM customers ${match}`,...args)?.n || 0);
    const rows = store.all(`${customerRankCte} SELECT * FROM customer_ranks ${match}
      ORDER BY amount DESC,name COLLATE NOCASE,id LIMIT ? OFFSET ?`,...args,limit,offset);
    res.setHeader('Cache-Control','private, no-store');
    res.json({customers:rows.map(shapeCustomerRank),total:count,offset,limit,hasMore:offset+rows.length<count,updatedAt:Date.now()});
  });
  router.get('/customer-ranking/:customerId', (req,res) => {
    const id=String(req.params.customerId), offset=Number(req.query.offset ?? 0), limit=20;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000000) { res.status(400).json({error:'راجع صفحة الفواتير.'}); return; }
    const customer = store.get(`${customerRankCte} SELECT * FROM customer_ranks WHERE id=?`,id);
    if (!customer) { res.status(404).json({error:'العميل غير موجود.'}); return; }
    const invoices = store.all(`SELECT s.id,n.number AS invoiceNumber,s.total_piasters AS original,s.paid_piasters AS paid,s.created_at AS createdAt,
      s.total_piasters-COALESCE((SELECT SUM(cl.amount_piasters) FROM office_corrections_v1 x
        JOIN office_correction_lines_v1 cl ON cl.correction_id=x.id WHERE x.sale_id=s.id),0) AS net,
      EXISTS(SELECT 1 FROM office_corrections_v1 x WHERE x.sale_id=s.id) AS corrected
      FROM office_sales_v1 s LEFT JOIN office_invoice_numbers_v1 n ON n.sale_id=s.id
      WHERE s.customer_id=? ORDER BY s.created_at DESC,s.rowid DESC LIMIT ? OFFSET ?`,id,limit+1,offset);
    const signed=balance(id), opening=!!store.get('SELECT 1 FROM office_debts_v1 WHERE customer_id=?',id);
    res.setHeader('Cache-Control','private, no-store');
    res.json({customer:shapeCustomerRank(customer),due:Math.max(signed,0)/100,credit:Math.max(-signed,0)/100,hasOpening:opening,
      invoices:invoices.slice(0,limit).map(i=>({...i,original:Number(i.original)/100,paid:Number(i.paid)/100,net:Number(i.net)/100,corrected:!!i.corrected})),
      offset,hasMore:invoices.length>limit,updatedAt:Date.now()});
  });
  // A read-only trace lets the office reconcile the numbers without editing historical entries.
  router.get('/statement/:customerId', (req,res) => {
    const so=Number(req.query.salesOffset??0),ro=Number(req.query.receiptsOffset??0);
    if(!Number.isSafeInteger(so)||!Number.isSafeInteger(ro)||so<0||ro<0||so>10000000||ro>10000000){res.status(400).json({error:'راجع صفحة كشف الحساب.'});return;}
    const customer=store.get('SELECT id,name,phone FROM customers WHERE id=?',String(req.params.customerId));
    if(!customer){res.status(404).json({error:'العميل غير موجود.'});return;}
    const opening=store.get('SELECT amount_piasters AS amount,actor_name AS actorName,created_at AS createdAt FROM office_debts_v1 WHERE customer_id=?',customer.id);
    const sales=store.all(`SELECT s.id,(SELECT number FROM office_invoice_numbers_v1 n WHERE n.sale_id=s.id) AS invoiceNumber,s.total_piasters AS total,s.paid_piasters AS paid,s.actor_name AS actorName,s.created_at AS createdAt,s.order_id AS orderId,
      w.name AS warehouseName,CASE WHEN a.sale_id IS NOT NULL THEN a.rep_name ELSE COALESCE(u.name,'') END AS repName,
      CASE WHEN a.sale_id IS NULL AND u.id IS NOT NULL THEN 'legacy' WHEN a.sale_id IS NULL THEN 'unknown' ELSE a.source END AS repSource,
      CASE WHEN a.sale_id IS NOT NULL AND a.rep_id IS NULL AND a.rep_name<>'' THEN 1 ELSE 0 END AS repDeleted
      FROM office_sales_v1 s JOIN warehouses w ON w.id=s.warehouse_id
      LEFT JOIN office_sale_rep_v1 a ON a.sale_id=s.id LEFT JOIN orders o ON o.id=s.order_id LEFT JOIN users u ON u.id=o.user_id
      WHERE s.customer_id=? ORDER BY s.created_at DESC,s.rowid DESC LIMIT 101 OFFSET ?`,customer.id,so);
    const receipts=store.all('SELECT id,amount_piasters AS amount,actor_name AS actorName,created_at AS createdAt,method FROM office_receipts_v1 WHERE customer_id=? ORDER BY created_at DESC,rowid DESC LIMIT 101 OFFSET ?',customer.id,ro);
    const moreSales=sales.length>100,moreReceipts=receipts.length>100;
    const signed=balance(String(customer.id));
    res.json({customer,opening:opening?{...opening,amount:Number(opening.amount)/100}:null,balance:signed/100,due:Math.max(signed,0)/100,credit:Math.max(-signed,0)/100,moreSales,moreReceipts,salesOffset:so,receiptsOffset:ro,
      sales:sales.slice(0,100).map(s=>({...s,total:Number(s.total)/100,paid:Number(s.paid)/100,corrected:!!store.get('SELECT 1 FROM office_corrections_v1 WHERE sale_id=?',s.id),
        lines:store.all('SELECT product_name AS name,unit,unit_size AS unitSize,milli_qty AS qty,price_piasters AS price,line_piasters AS amount FROM office_sales_lines_v1 WHERE sale_id=? ORDER BY rowid',s.id)
          .map(l=>({...l,qty:Number(l.qty)/1000,price:Number(l.price)/100,amount:Number(l.amount)/100}))})),
      receipts:receipts.slice(0,100).map(r=>({...r,amount:Number(r.amount)/100,corrected:!!store.get('SELECT 1 FROM office_corrections_v1 WHERE receipt_id=?',r.id)}))});
  });
  // Search the full invoice history, not just the overview's latest 50. Keep filtering and
  // pagination on the server and use bound parameters; a search never changes accounting.
  /**
   * An invoice, by the number written on the paper.
   *
   * The return screen asks the person holding the receipt for the number he can read — «فاتورة ١١٥» —
   * not for a UUID he has never seen. Returns the sale id so the correction endpoints, which work in
   * ids, can be reached from a number. `null` when no invoice carries it; the screen then says so
   * instead of guessing, because a return against the wrong invoice moves the wrong money.
   */
  router.get('/invoice-by-number/:number', (req,res) => {
    const raw=String(req.params.number??'').trim();
    // Invoice numbers are positive integers. Anything else is a typed mistake, not an id.
    if(!/^[0-9]{1,9}$/.test(raw) || Number(raw)<1){res.status(400).json({error:'رقم الفاتورة أرقام صحيحة موجبة.',code:'NUMBER_INVALID'});return;}
    // The net total, not the original: an invoice with a return on it is worth what is left of it,
    // and the screen that opened it is about to record another return against that remainder.
    const row=store.get(`SELECT s.id AS saleId,n.number AS invoiceNumber,c.name AS customerName,w.name AS warehouseName,
        (SELECT COALESCE(SUM(l.line_piasters),0) FROM office_sales_lines_net_v1 l WHERE l.sale_id=s.id) AS total,
        s.total_piasters AS original,s.paid_piasters AS paid,s.created_at AS createdAt
      FROM office_invoice_numbers_v1 n JOIN office_sales_v1 s ON s.id=n.sale_id
      JOIN customers c ON c.id=s.customer_id JOIN warehouses w ON w.id=s.warehouse_id
      WHERE n.number=?`,Number(raw));
    res.setHeader('Cache-Control','private, no-store');
    if(!row){res.status(404).json({error:`مفيش فاتورة برقم ${raw}. راجع الرقم اللي على الورقة.`,code:'INVOICE_NOT_FOUND'});return;}
    res.json({invoice:{saleId:row.saleId,invoiceNumber:Number(row.invoiceNumber),customerName:row.customerName,
      warehouseName:row.warehouseName,total:Number(row.total)/100,original:Number(row.original)/100,
      paid:Number(row.paid)/100,createdAt:row.createdAt}});
  });
  router.get('/invoices', (req,res) => {
    if (req.query.q !== undefined && typeof req.query.q !== 'string') { res.status(400).json({error:'راجع عبارة البحث.'}); return; }
    const query=foldSearch(String(req.query.q ?? ''));
    const offset=Number(req.query.offset ?? 0), limit=30;
    if(query.length>120 || !Number.isSafeInteger(offset) || offset<0 || offset>10000000){res.status(400).json({error:'راجع البحث أو صفحة الفواتير.'});return;}
    const rows=store.all(`SELECT s.id,n.number AS invoiceNumber,c.name AS customerName,c.phone AS customerPhone,w.name AS warehouseName,
      snap.customer_name AS originalCustomerName,snap.phone AS originalCustomerPhone,snap.warehouse_name AS originalWarehouseName,
      s.total_piasters AS total,s.paid_piasters AS paid,s.created_at AS createdAt,
      EXISTS(SELECT 1 FROM office_corrections_v1 x WHERE x.sale_id=s.id) AS corrected
      FROM office_sales_v1 s JOIN customers c ON c.id=s.customer_id JOIN warehouses w ON w.id=s.warehouse_id
      LEFT JOIN office_invoice_numbers_v1 n ON n.sale_id=s.id LEFT JOIN office_invoice_snapshots_v1 snap ON snap.sale_id=s.id
      WHERE (?='' OR instr(${searchColumn('c.name')},lower(?))>0 OR instr(${searchColumn('c.phone')},?)>0 OR instr(lower(s.id),lower(?))>0
        OR instr(CAST(n.number AS TEXT),?)>0 OR instr(${searchColumn('w.name')},lower(?))>0
        OR instr(${searchColumn('snap.customer_name')},lower(?))>0 OR instr(${searchColumn('snap.phone')},?)>0 OR instr(${searchColumn('snap.warehouse_name')},lower(?))>0)
      ORDER BY CASE WHEN ?<>'' AND CAST(n.number AS TEXT)=? THEN 0 ELSE 1 END,s.created_at DESC,s.rowid DESC LIMIT ? OFFSET ?`,query,query,query,query,query,query,query,query,query,query,query,limit+1,offset);
    res.setHeader('Cache-Control','private, no-store');
    res.json({invoices:rows.slice(0,limit).map(x=>({...x,total:Number(x.total)/100,paid:Number(x.paid)/100})),offset,hasMore:rows.length>limit});
  });
  /**
   * «الربح»: what the period earned, what its goods cost, and what is left.
   *
   * Until this existed the office could read revenue and never margin — the purchase side of the
   * business was invisible to the system, so «the month was good» meant the sales number was big.
   *
   * Two facts are deliberately kept apart:
   *   - lines sold from stock with a recorded cost produce a real gross profit;
   *   - lines sold from stock nobody has ever priced produce **no** profit figure, and their sale
   *     value is reported as «غير مسعّر» rather than counted as 100% profit. A margin that silently
   *     treats every unrecorded kilogram as free is worse than no margin at all: it is a number that
   *     looks complete and is not.
   */
  router.get('/profit', (req,res) => {
    const from=String(req.query.from??''),to=String(req.query.to??'');
    if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)||from>to){res.status(400).json({error:'اختار فترة صحيحة للربح (من - إلى).',code:'DATE_INVALID'});return;}
    const start=dayBounds(from,timezone).start,end=dayBounds(to,timezone).end;
    const rows=store.all(`SELECT l.id AS lineId,l.sale_id AS saleId,l.product_id AS productId,l.product_name AS productName,
        l.unit,l.unit_size AS unitSize,l.milli_qty AS qtyMilli,l.line_piasters AS amount,
        c.unit_cost_milli_piasters AS unitCostMilli
      FROM office_sales_net_v1 s JOIN office_sales_lines_net_v1 l ON l.sale_id=s.id
      LEFT JOIN office_sale_line_costs_v1 c ON c.sale_id=l.sale_id AND c.line_id=l.id
      WHERE s.created_at>=? AND s.created_at<? AND l.milli_qty>0`,start,end) as Array<Record<string,any>>;
    let revenue=0,cost=0,pricedRevenue=0,unpricedRevenue=0;
    const byProduct=new Map<string,{productId:string;productName:string;unit:string;unitSize:string;qtyMilli:number;revenue:number;cost:number;unpricedRevenue:number}>();
    for(const row of rows){
      const amount=Number(row.amount), qtyMilli=Number(row.qtyMilli);
      revenue+=amount;
      let rowCost:number|null=null;
      if(row.unitCostMilli!==null&&row.unitCostMilli!==undefined){
        /*
         * Both numbers are «per thousand» but of different things: the cost is thousandths of a
         * piaster per *unit*, and the quantity is thousandths of a *unit*. A line of ten sacks at a
         * cost of 200 piasters is ten sacks times 200 piasters — so the two thousands cancel and the
         * result is whole piasters. Dividing one more time is the bug that made a 200-pound sack look
         * like 200,000 pounds of cost.
         */
        rowCost=Math.round(Number(row.unitCostMilli)*qtyMilli/1_000_000);
        cost+=rowCost; pricedRevenue+=amount;
      } else unpricedRevenue+=amount;
      const key=String(row.productId);
      const item=byProduct.get(key)??{productId:key,productName:String(row.productName),unit:String(row.unit),unitSize:String(row.unitSize??''),qtyMilli:0,revenue:0,cost:0,unpricedRevenue:0};
      item.qtyMilli+=qtyMilli; item.revenue+=amount;
      if(rowCost===null) item.unpricedRevenue+=amount; else item.cost+=rowCost;
      byProduct.set(key,item);
    }
    /*
     * What the shop spent that was not stock, in the same period.
     *
     * Gross profit alone is the number that flatters: it answers «did the sacks sell above cost» and
     * the owner hears «did the month make money», while rent and wages never appear. They appear
     * here, and the net is reported separately — a margin is not a result.
     */
    const expenseRows=store.all(`SELECT category,SUM(amount_piasters) AS total FROM expenses_v1
      WHERE spent_on>=? AND spent_on<=? GROUP BY category`,from,to) as Array<Record<string,any>>;
    let expenses=0;
    for(const row of expenseRows) expenses+=Number(row.total);
    /*
     * Goods that left the shelf without being sold.
     *
     * A supplier return is excluded on purpose: those goods came back as a credit, so the shop is
     * whole and calling it a loss would understate the month twice — once here and once in what it
     * owes the supplier. What remains is genuinely gone: write-offs, stocktake shortfalls, and goods
     * that came back from a customer damaged.
     *
     * Counted by the day the movement happened, in the same period as the sales it sits beside.
     */
    const lossRows=store.all(`SELECT source,SUM(amount_piasters) AS total,COUNT(*) AS rows,
        SUM(CASE WHEN source='damaged' THEN amount_piasters ELSE 0 END) AS damaged
      FROM inventory_loss_values_v1
      WHERE source<>'supplier_return' AND created_at>=? AND created_at<?
      GROUP BY source`,start,end) as Array<Record<string,any>>;
    let losses=0;
    for(const row of lossRows) losses+=Number(row.total);
    /*
     * Movements that took stock off a shelf and have no cost row behind them.
     *
     * The test is «no row», not «the product has no price today». A movement priced at boot from the
     * price of its own month is not unpriced just because the product's average has moved since, and
     * a write-off made before the item was ever bought is unpriced even though a price exists now.
     *
     * Sales are left out for the same reason they are left out of the backfill: their cost is on the
     * sale line, so calling them unpriced losses would report every good sale as a warning. Supplier
     * returns are left out because they are not in the loss figure at all — they are a credit.
     */
    const unpricedLossRows=store.all(`SELECT COUNT(*) AS n FROM inventory_movements m
      WHERE m.milli_qty>0
        AND (
          -- goods that left a shelf: a write-off, a count, a correction
          (m.kind IN ('out','count','adjust') AND m.source NOT IN ('sale','sale_correction')
            AND COALESCE(m.note,'') NOT LIKE 'صرف للفاتورة رقم %')
          -- damaged goods that came back: an 'in' to the damaged shelf, so no kind-based filter sees it
          OR (m.kind='in' AND m.source='sale_correction' AND COALESCE(m.note,'') LIKE 'مرتجع تالف لـ%')
        )
        -- a supplier return is a credit, not a loss: counting it here would call a credit note a loss
        AND m.kind<>'supplier_return' AND m.source<>'supplier_return'
        AND m.created_at>=? AND m.created_at<?
        AND NOT EXISTS(SELECT 1 FROM inventory_loss_values_v1 l WHERE l.movement_id=m.id)`,start,end) as Array<Record<string,any>>;
    const unpricedLosses=Number(unpricedLossRows[0]?.n ?? 0);
    if(![revenue,cost,pricedRevenue,unpricedRevenue,expenses,losses].every(Number.isSafeInteger)){res.status(413).json({error:'الفترة أكبر من الحد الآمن للحساب؛ اختار فترة أقصر.'});return;}
    res.setHeader('Cache-Control','private, no-store');
    res.json({
      from,to,timezone,
      // Pounds on the way out; the integers above are the arithmetic.
      revenue:revenue/100, cost:cost/100, grossProfit:(pricedRevenue-cost)/100,
      pricedRevenue:pricedRevenue/100, unpricedRevenue:unpricedRevenue/100,
      expenses:expenses/100,
      expensesByCategory:expenseRows.map(row=>({category:String(row.category),total:Number(row.total)/100})),
      // Goods that left without being sold, excluding supplier returns (those are a credit).
      losses:losses/100,
      lossesBySource:lossRows.map(row=>({source:String(row.source),total:Number(row.total)/100,count:Number(row.rows)})),
      // Movements in the period whose product has no recorded purchase cost. The loss figure above
      // therefore describes part of the period, and the screen says so rather than implying zero.
      unpricedLossMovements:unpricedLosses,
      // Net of *priced* revenue only: an unpriced sale is excluded from the gross profit above, and
      // counting its revenue here would make the two numbers describe different things. Losses are
      // subtracted here and not from the gross profit, because gross profit is about the goods that
      // sold — the two losses are named beside it.
      netProfit:(pricedRevenue-cost-expenses-losses)/100,
      // The share of the period that could actually be costed. Not a decoration: at 40% the profit
      // number describes 40% of the month, and the screen has to say so next to it.
      pricedShare:revenue?pricedRevenue/revenue:null,
      products:[...byProduct.values()].sort((a,b)=>b.revenue-a.revenue||a.productId.localeCompare(b.productId)).map(item=>({
        productId:item.productId,productName:item.productName,unit:item.unit,unitSize:item.unitSize,
        qty:item.qtyMilli/1000,revenue:item.revenue/100,
        cost:item.cost?item.cost/100:null,
        grossProfit:(item.revenue-item.unpricedRevenue-item.cost)/100,
        unpricedRevenue:item.unpricedRevenue/100,
      })),
    });
  });

  router.get('/overview', (_req,res) => {
    const totals=store.get(`SELECT COUNT(*) AS count,COALESCE(SUM(total_piasters),0) AS sales FROM office_sales_net_v1`)!;
    const paid=Number(store.get('SELECT COALESCE(SUM(paid_piasters),0) AS n FROM office_sales_v1')?.n||0);
    const receipts=Number(store.get('SELECT COALESCE(SUM(amount_piasters),0) AS n FROM office_receipts_v1')?.n||0);
    const cashCorrections=Number(store.get('SELECT COALESCE(SUM(cash_piasters),0) AS n FROM office_corrections_v1')?.n||0);
    // Aggregate each source independently before joining: joining the underlying rows directly
    // would multiply invoices, receipts and correction lines, changing financial balances.
    // Preserve the same six terms and integer-piaster arithmetic as balance(customerId).
    const accounts=store.all(`WITH
      debts AS (SELECT customer_id,SUM(amount_piasters) AS amount FROM office_debts_v1 GROUP BY customer_id),
      sales AS (SELECT customer_id,SUM(total_piasters-paid_piasters) AS amount FROM office_sales_v1 GROUP BY customer_id),
      receipts AS (SELECT customer_id,SUM(amount_piasters) AS amount FROM office_receipts_v1 GROUP BY customer_id),
      line_corrections AS (SELECT s.customer_id,SUM(cl.amount_piasters) AS amount FROM office_correction_lines_v1 cl JOIN office_corrections_v1 x ON x.id=cl.correction_id JOIN office_sales_v1 s ON s.id=x.sale_id GROUP BY s.customer_id),
      sale_cash AS (SELECT s.customer_id,SUM(x.cash_piasters) AS amount FROM office_sales_v1 s JOIN office_corrections_v1 x ON x.sale_id=s.id GROUP BY s.customer_id),
      receipt_cash AS (SELECT r.customer_id,SUM(x.cash_piasters) AS amount FROM office_receipts_v1 r JOIN office_corrections_v1 x ON x.receipt_id=r.id GROUP BY r.customer_id),
      debt_corrections AS (SELECT customer_id,SUM(amount_piasters) AS amount FROM office_debt_corrections_v1 GROUP BY customer_id)
      SELECT c.id,c.name,c.phone,COALESCE(d.amount,0)+COALESCE(s.amount,0)-COALESCE(r.amount,0)-COALESCE(l.amount,0)+COALESCE(sc.amount,0)+COALESCE(rc.amount,0)+COALESCE(dc.amount,0) AS balance
      FROM customers c LEFT JOIN debts d ON d.customer_id=c.id LEFT JOIN sales s ON s.customer_id=c.id
      LEFT JOIN receipts r ON r.customer_id=c.id LEFT JOIN line_corrections l ON l.customer_id=c.id
      LEFT JOIN sale_cash sc ON sc.customer_id=c.id LEFT JOIN receipt_cash rc ON rc.customer_id=c.id
      LEFT JOIN debt_corrections dc ON dc.customer_id=c.id ORDER BY c.rowid`).map(c=>({...c,balance:Number(c.balance)}));
    const debtors=accounts.filter(c=>c.balance>0).sort((a,b)=>b.balance-a.balance);
    const creditors=accounts.filter(c=>c.balance<0).sort((a,b)=>a.balance-b.balance);
    const latest=store.all(`SELECT s.id,(SELECT number FROM office_invoice_numbers_v1 n WHERE n.sale_id=s.id) AS invoiceNumber,s.order_id AS orderId,c.name AS customerName,w.name AS warehouseName,
      s.total_piasters AS total,s.paid_piasters AS paid,s.created_at AS createdAt, EXISTS(SELECT 1 FROM office_corrections_v1 x WHERE x.sale_id=s.id) AS corrected FROM office_sales_v1 s
      JOIN customers c ON c.id=s.customer_id JOIN warehouses w ON w.id=s.warehouse_id ORDER BY s.created_at DESC,s.rowid DESC LIMIT 50`);
    const soldItems=store.all(`SELECT product_name AS name,unit,unit_size AS unitSize,SUM(milli_qty) AS qty,SUM(line_piasters) AS amount
      FROM office_sales_lines_net_v1 WHERE milli_qty>0 GROUP BY product_id,product_name,unit,unit_size ORDER BY amount DESC,name COLLATE NOCASE`);
    const payments=store.all(`SELECT c.name AS customerName,r.amount_piasters AS amount,r.created_at AS createdAt,r.method, EXISTS(SELECT 1 FROM office_corrections_v1 x WHERE x.receipt_id=r.id) AS corrected
      FROM office_receipts_v1 r JOIN customers c ON c.id=r.customer_id ORDER BY r.created_at DESC,r.rowid DESC LIMIT 50`);
    const stock=store.all(`SELECT w.id AS warehouseId,w.name AS warehouseName,p.id AS productId,p.name AS productName,p.unit,p.unit_size AS unitSize,
      s.milli_qty AS qty FROM warehouse_stock s JOIN warehouses w ON w.id=s.warehouse_id JOIN products p ON p.id=s.product_id
      WHERE p.active=1 AND w.id NOT IN (SELECT warehouse_id FROM damaged_warehouse_v1) ORDER BY w.name COLLATE NOCASE,p.name COLLATE NOCASE`);
    res.json({ count:Number(totals.count), sales:Number(totals.sales)/100, collected:(paid+receipts-cashCorrections)/100,
      due:debtors.reduce((sum,row)=>sum+row.balance,0)/100,credit:creditors.reduce((sum,row)=>sum-row.balance,0)/100,
      debtors:debtors.map(x=>({...x,due:x.balance/100})),creditors:creditors.map(x=>({...x,credit:-x.balance/100})), latest:latest.map(x=>({...x,total:Number(x.total)/100,paid:Number(x.paid)/100})),
      soldItems:soldItems.map(x=>({...x,qty:Number(x.qty)/1000,amount:Number(x.amount)/100})),
      payments:payments.map(x=>({...x,amount:Number(x.amount)/100})),
      stock:stock.map(x=>({...x,qty:x.qty===null?null:Number(x.qty)/1000})) });
  });
  // All amounts sent to the correction API are integer piasters / thousandths of a unit.
  // Corrections and physical returns are independent: a return may be recorded later, but
  // cannot exceed the corrected quantity. Cash corrections can never exceed the original payment.
  function detail(type:string,targetId:string) {
    if(type!=='sale'&&type!=='receipt')return null;
    const sale=type==='sale';
    const record=sale?store.get(`SELECT s.id,(SELECT number FROM office_invoice_numbers_v1 n WHERE n.sale_id=s.id) AS invoiceNumber,s.customer_id AS customerId,s.warehouse_id AS warehouseId,s.total_piasters AS total,
      s.paid_piasters AS paid,s.created_at AS createdAt,s.actor_name AS actorName,c.name AS currentName,c.phone AS currentPhone,
      c.governorate AS currentGovernorate,c.district AS currentDistrict,c.village AS currentVillage,w.name AS currentWarehouse
      FROM office_sales_v1 s JOIN customers c ON c.id=s.customer_id JOIN warehouses w ON w.id=s.warehouse_id WHERE s.id=?`,targetId):
      store.get('SELECT r.id,r.customer_id AS customerId,r.amount_piasters AS paid,r.created_at AS createdAt,r.actor_name AS actorName,r.method,c.name AS currentName FROM office_receipts_v1 r JOIN customers c ON c.id=r.customer_id WHERE r.id=?',targetId);
    if(!record)return null;
    const key=sale?'sale_id':'receipt_id';
    const events=store.all(`SELECT id,reason,cash_kind AS cashKind,cash_piasters AS cash,actor_name AS actorName,created_at AS createdAt FROM office_corrections_v1 WHERE ${key}=? ORDER BY created_at,rowid`,targetId)
      .map(e=>({...e,lines:store.all(`SELECT l.product_name AS name,l.unit,l.unit_size AS unitSize,cl.corrected_milli AS corrected,cl.returned_milli AS returned,cl.amount_piasters AS amount,cl.stock_kind AS stockKind,
         COALESCE(d.milli_qty,0) AS damaged, w.name AS damagedWarehouseName
         FROM office_correction_lines_v1 cl JOIN office_sales_lines_v1 l ON l.id=cl.line_id
         LEFT JOIN damaged_return_lines_v1 d ON d.correction_id=cl.correction_id AND d.line_id=cl.line_id
         LEFT JOIN warehouses w ON w.id=d.warehouse_id WHERE cl.correction_id=? ORDER BY l.rowid`,e.id)}));
    /*
     * `stockKind` is the kind of the return already recorded on a line.
     *
     * The correction route requires it on every line that returns quantity and refuses the whole
     * request otherwise. Without the column a caller rebuilding a correction from this response has
     * the returned quantity but no kind and no way to learn one, so the correction cannot be
     * submitted at all — and the screen reports a validation error about the lines rather than a
     * field the API never sent. The newest correction's kind wins, because a correction is replayed
     * against the state it was read from.
     */
    const lines=sale?store.all(`SELECT l.id,l.product_name AS name,l.unit,l.unit_size AS unitSize,l.milli_qty AS qty,l.price_piasters AS price,l.line_piasters AS amount,
      COALESCE((SELECT SUM(corrected_milli) FROM office_correction_lines_v1 cl WHERE cl.line_id=l.id),0) AS corrected,
      COALESCE((SELECT SUM(returned_milli) FROM office_correction_lines_v1 cl WHERE cl.line_id=l.id),0) AS returned,
      COALESCE((SELECT SUM(amount_piasters) FROM office_correction_lines_v1 cl WHERE cl.line_id=l.id),0) AS correctedAmount,
      (SELECT cl.stock_kind FROM office_correction_lines_v1 cl
        WHERE cl.line_id=l.id AND cl.stock_kind IS NOT NULL ORDER BY cl.rowid DESC LIMIT 1) AS stockKind
      FROM office_sales_lines_v1 l WHERE l.sale_id=? ORDER BY l.rowid`,targetId):[];
    const snapshot=sale?store.get('SELECT customer_name AS customerName,phone,governorate,district,village,warehouse_name AS warehouseName,rep_name AS repName FROM office_invoice_snapshots_v1 WHERE sale_id=?',targetId):null;
    const version=createHash('sha256').update(JSON.stringify({record,snapshot:snapshot??null,lines,events})).digest('hex');
    return {type,record,lines,events,version,revision:events.length,balancePiasters:balance(String(record.customerId)),
      cashRemaining:Number(record.paid)-Number(store.get(`SELECT COALESCE(SUM(cash_piasters),0) AS n FROM office_corrections_v1 WHERE ${key}=?`,targetId)?.n||0),snapshot:snapshot??null};
  }
  // A GET, so it must not take the write lock: a statement being read on a busy installation
  // should not queue behind — or in front of — every sale. Consistency is still guaranteed, because
  // every statement inside a deferred transaction sees the same snapshot.
  const readDetail=(type:string,targetId:string):ReturnType<typeof detail>=>store.readTransaction(()=>detail(type,targetId));
  /**
   * The old balance — the debt a customer walked in with — was recorded exactly once and could
   * never be changed, so one mistyped digit meant editing the database by hand while every
   * running total silently disagreed with the paper. It gets the same shape as the other two
   * correction targets: the original amount, the corrections applied to it, and the revision that
   * makes a stale screen fail loudly instead of overwriting a colleague.
   */
  const openingDetail=(customerId:string)=>{
    const record=store.get('SELECT d.id,d.customer_id AS customerId,d.amount_piasters AS amount,d.created_at AS createdAt,d.actor_name AS actorName,c.name AS currentName,c.phone AS currentPhone FROM office_debts_v1 d JOIN customers c ON c.id=d.customer_id WHERE d.customer_id=?',customerId);
    if(!record)return null;
    const events=store.all('SELECT id,reason,amount_piasters AS amount,actor_name AS actorName,created_at AS createdAt FROM office_debt_corrections_v1 WHERE customer_id=? ORDER BY created_at,rowid',customerId);
    const corrected=events.reduce((sum,event)=>sum+Number(event.amount),0);
    const current=Number(record.amount)+corrected;
    const version=createHash('sha256').update(JSON.stringify({record,events})).digest('hex');
    return {type:'opening',record,lines:[],events,version,revision:events.length,correctedAmount:corrected,currentAmount:current,
      balancePiasters:balance(customerId),cashRemaining:0,snapshot:null};
  };
  router.get('/invoice/:saleId/pdf',async(req,res)=>{
    const id=String(req.params.saleId);if(!z.uuid().safeParse(id).success){res.status(404).json({error:'البيعة غير موجودة.'});return;}
    const current=readDetail('sale',id);if(!current){res.status(404).json({error:'البيعة غير موجودة.'});return;}
    if(typeof req.query.version!=='string'||req.query.version!==current.version){res.status(409).json({error:'الفاتورة اتغيرت. ارجع وافتحها من جديد قبل التحميل.',code:'INVOICE_CHANGED'});return;}
    try {
      const bytes=await invoicePdf(current,timezone,Date.now());
      res.setHeader('Cache-Control','private, no-store');res.setHeader('Content-Type','application/pdf');
      res.setHeader('Content-Disposition',`attachment; filename="invoice-${current.record.invoiceNumber}.pdf"`);res.send(bytes);
    }catch(error){recordError(req,error,500);console.error('[invoice pdf]',error);res.status(500).json({error:'تعذر إنشاء ملف الفاتورة. حاول مرة أخرى.'});}
  });
  router.get('/corrections/:type/:targetId',(req,res)=>{
    const type=String(req.params.type),targetId=String(req.params.targetId);
    const opening=():ReturnType<typeof openingDetail>=>{let value:ReturnType<typeof openingDetail>=null;store.transaction(()=>{value=openingDetail(targetId);});return value;};
    const result=type==='opening'?opening():readDetail(type,targetId);
    if(!result){res.status(404).json({error:'العملية غير موجودة.'});return;}
    res.setHeader('Cache-Control','private, no-store');res.json(result);
  });
  // A delayed correction can alter both the account and stock. Settle its identity while
  // holding the same write lock as creation; a recorded ID is not proof of matching content.
  router.post('/corrections/settle-rejection',(req,res)=>{
    const parsed=z.object({id:z.uuid()}).strict().safeParse(req.body);
    if(!parsed.success){res.status(400).json({error:'معرّف التصحيح غير صحيح.'});return;}
    const requestId=parsed.data.id,actor=res.locals.user;
    let state:'recorded'|'cancelled'='cancelled';
    try{store.transaction(()=>{
      if(store.get('SELECT 1 FROM office_corrections_v1 WHERE id=?',requestId)){state='recorded';return;}
      const guard=store.get('SELECT actor_id FROM cancelled_corrections_v1 WHERE id=?',requestId);
      if(guard){if(guard.actor_id!==actor.id)throw Error('REQUEST_CONFLICT');return;}
      store.run('INSERT INTO cancelled_corrections_v1(id,actor_id,created_at) VALUES(?,?,?)',requestId,actor.id,Date.now());
      store.audit(actor.id,'sales.correction_cancelled',{correctionId:requestId});
    });}catch(e){if((e as Error).message==='REQUEST_CONFLICT'){res.status(409).json({error:'رقم العملية مستخدم لحساب آخر؛ راجع المسؤول.',code:'REQUEST_CONFLICT'});return;}throw e;}
    res.json({ok:true,state,requestId});
  });
  // A cancelled debt correction must not land after the office gave up waiting for it.
  router.post('/corrections/opening/settle-rejection',(req,res)=>{
    const parsed=z.object({id:z.uuid()}).strict().safeParse(req.body);
    if(!parsed.success){res.status(400).json({error:'معرّف التصحيح غير صحيح.'});return;}
    const requestId=parsed.data.id,actor=res.locals.user;
    let state:'recorded'|'cancelled'='cancelled';
    try{store.transaction(()=>{
      if(store.get('SELECT 1 FROM office_debt_corrections_v1 WHERE id=?',requestId)){state='recorded';return;}
      const guard=store.get('SELECT actor_id FROM cancelled_debt_corrections_v1 WHERE id=?',requestId);
      if(guard){if(guard.actor_id!==actor.id)throw Error('REQUEST_CONFLICT');return;}
      store.run('INSERT INTO cancelled_debt_corrections_v1(id,actor_id,created_at) VALUES(?,?,?)',requestId,actor.id,Date.now());
      store.audit(actor.id,'sales.debt_correction_cancelled',{correctionId:requestId});
    });}catch(e){if((e as Error).message==='REQUEST_CONFLICT'){res.status(409).json({error:'رقم العملية مستخدم لحساب آخر؛ راجع المسؤول.',code:'REQUEST_CONFLICT'});return;}throw e;}
    res.json({ok:true,state,requestId});
  });

  router.post('/corrections/opening/:customerId',(req,res)=>{
    const customerId=String(req.params.customerId), parsed=openingCorrectionBody.safeParse(req.body);
    if(!parsed.success){res.status(400).json({error:'راجع بيانات تصحيح المديونية وسببه.'});return;}
    const data=parsed.data,actor=res.locals.user,request=JSON.stringify({customerId,...data});
    const old=duplicate('office_debt_corrections_v1',data.id,request,actor.id);
    if(old){res.status(old===1?200:409).json(old===1?{ok:true,duplicate:true,requestId:data.id}:{error:'رقم العملية مستخدم لبيانات مختلفة.',code:'REQUEST_CONFLICT'});return;}
    let replay=false;
    try{store.transaction(()=>{
      if(store.get('SELECT 1 FROM cancelled_debt_corrections_v1 WHERE id=?',data.id))throw Error('REQUEST_CANCELLED');
      const locked=duplicate('office_debt_corrections_v1',data.id,request,actor.id);
      if(locked===1){replay=true;return;} if(locked===-1)throw Error('REQUEST_CONFLICT');
      const current=openingDetail(customerId);if(!current)throw Error('NOT_FOUND');
      if(current.balancePiasters!==data.balancePiasters || current.revision!==data.revision)throw Error('STALE');
      const next=current.currentAmount+Number(data.amountPiasters);
      // The debt cannot go below zero: a negative opening balance would read as a credit the
      // customer never gave, and every running total would start from a lie.
      if(next<0)throw Error('QUANTITY');
      store.run('INSERT INTO office_debt_corrections_v1 VALUES(?,?,?,?,?,?,?,?)',data.id,customerId,data.amountPiasters,data.reason,actor.id,actor.name,request,Date.now());
      store.audit(actor.id,'sales.debt_correction',{correctionId:data.id,customerId,amountPiasters:data.amountPiasters});
    });}catch(e){const code=(e as Error).message;const errors:Record<string,string>={
      REQUEST_CANCELLED:'التصحيح ده اتوقف قبل التسجيل؛ راجع المكتب قبل إنشاء تصحيح آخر.',
      REQUEST_CONFLICT:'رقم العملية مستخدم لبيانات مختلفة.',NOT_FOUND:'المديونية دي مش مسجلة للعميل.',
      STALE:'المديونية اتغيرت؛ افتحها وراجعها من جديد.',QUANTITY:'التصحيح يخلي المديونية أقل من صفر.'};
      if(errors[code]){res.status(409).json({error:errors[code],code});return;}throw e;}
    if(replay){res.json({ok:true,duplicate:true,requestId:data.id});return;}
    res.status(201).json({ok:true,duplicate:false,requestId:data.id});
  });
  router.post('/corrections/:type/:targetId',(req,res)=>{
    const type=String(req.params.type),targetId=String(req.params.targetId), parsed=correctionBody.safeParse(req.body);
    if(!parsed.success || (type!=='sale'&&type!=='receipt')){res.status(400).json({error:'راجع بيانات التصحيح وسببه.'});return;}
    const data=parsed.data,actor=res.locals.user,request=JSON.stringify({type,targetId,...data});
    const old=duplicate('office_corrections_v1',data.id,request,actor.id);
    if(old){res.status(old===1?200:409).json(old===1?{ok:true,duplicate:true,requestId:data.id}:{error:'رقم العملية مستخدم لبيانات مختلفة.',code:'REQUEST_CONFLICT'});return;}
    let replay=false;
    try {store.transaction(()=>{
      if(store.get('SELECT 1 FROM cancelled_corrections_v1 WHERE id=?',data.id))throw Error('REQUEST_CANCELLED');
      const locked=duplicate('office_corrections_v1',data.id,request,actor.id);
      if(locked===1){replay=true;return;} if(locked===-1)throw Error('REQUEST_CONFLICT');
      const current=detail(type,targetId);if(!current)throw Error('NOT_FOUND');
      if(current.balancePiasters!==data.balancePiasters || current.revision!==data.revision)throw Error('STALE');
      if(new Set(data.lines.map(l=>l.lineId)).size!==data.lines.length || (type==='receipt'&&data.lines.length))throw Error('LINES');
      if(!data.cash&&!data.lines.some(l=>l.correctedMilli||l.returnedMilli))throw Error('EMPTY');
      /*
       * The cash ceiling is what is still recorded as paid on this operation.
       *
       * A refund is not a free-standing payment: it gives back money the customer already handed
       * over, so the invoice stops being settled for that amount and the balance rises again. That
       * is why a refund larger than what remains paid is refused — there is no more of his money in
       * the till to give. A refund larger than the *return* is a different thing and is allowed: the
       * customer keeps goods he still owes for, and the balance records the debt. Both directions
       * are pinned in customer-credit-balance.test.ts.
       */
      if(data.cash && data.cash.amountPiasters>current.cashRemaining)throw Error('CASH');
      const calculated=data.lines.map(x=>{
        const line=current.lines.find(l=>l.id===x.lineId);if(!line || (!x.correctedMilli&&!x.returnedMilli) || (!!x.returnedMilli !== !!x.stockKind))throw Error('LINES');
        if ((x.damagedMilli ?? 0) > x.returnedMilli || ((x.damagedMilli ?? 0)>0 && x.stockKind!=='returned')) throw Error('LINES');
        const corrected=Number(line.corrected)+x.correctedMilli, returned=Number(line.returned)+x.returnedMilli;
        if(corrected>Number(line.qty)||returned>corrected)throw Error('QUANTITY');
        // Cumulative rounding means splitting a correction cannot create or lose piasters.
        const cumulative=Number((BigInt(corrected)*BigInt(Number(line.price))+500n)/1000n);
        const amount=cumulative-Number(line.correctedAmount);
        if(amount<0||cumulative>Number(line.amount))throw Error('QUANTITY');
        return {...x,line,amount};
      });
      const now=Date.now();
      const invoiceReference=current.record.invoiceNumber == null ? `البيعة ${targetId}` : `الفاتورة رقم ${current.record.invoiceNumber}`;
      store.run('INSERT INTO office_corrections_v1 VALUES(?,?,?,?,?,?,?,?,?,?)',data.id,type==='sale'?targetId:null,type==='receipt'?targetId:null,data.reason,data.cash?.kind??null,data.cash?.amountPiasters??0,actor.id,actor.name,request,now);
      for(const x of calculated){
        store.run('INSERT INTO office_correction_lines_v1 VALUES(?,?,?,?,?,?)',data.id,x.lineId,x.correctedMilli,x.returnedMilli,x.amount,x.stockKind);
        if(x.returnedMilli){
          const damaged=x.damagedMilli ?? 0, good=x.returnedMilli-damaged;
          const product=store.get('SELECT product_id FROM office_sales_lines_v1 WHERE id=?',x.lineId)!;
          if(good){
            const stock=store.get('SELECT milli_qty FROM warehouse_stock WHERE warehouse_id=? AND product_id=?',current.record.warehouseId,product.product_id);
            if(!stock || Number(stock.milli_qty)>Number.MAX_SAFE_INTEGER-good)throw Error('STOCK');
            store.run('UPDATE warehouse_stock SET milli_qty=milli_qty+? WHERE warehouse_id=? AND product_id=?',good,current.record.warehouseId,product.product_id);
            store.run("INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_id,actor_name,created_at) VALUES(?,'in',?,NULL,?,?,?,'sale_correction',?,?,?)",randomUUID(),product.product_id,current.record.warehouseId,good,`${x.stockKind==='error'?'تصحيح خصم مخزون بالخطأ':'إرجاع بضاعة سليمة'} لـ${invoiceReference} - مرجع التصحيح ${data.id}`,actor.id,actor.name,now);
            // The goods came out of a batch; they go back into it, so its remaining count stays true.
            returnToBatches(store, current.record.id, x.lineId, good);
          }
          if(damaged){
            const damagedId=damagedWarehouse(now);
            const stock=store.get('SELECT milli_qty FROM warehouse_stock WHERE warehouse_id=? AND product_id=?',damagedId,product.product_id);
            if(stock && Number(stock.milli_qty)>Number.MAX_SAFE_INTEGER-damaged)throw Error('STOCK');
            store.run('INSERT INTO warehouse_stock(warehouse_id,product_id,milli_qty) VALUES(?,?,?) ON CONFLICT(warehouse_id,product_id) DO UPDATE SET milli_qty=milli_qty+excluded.milli_qty',damagedId,product.product_id,damaged);
            const damagedMovement=randomUUID();
            store.run("INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_id,actor_name,created_at) VALUES(?,'in',?,NULL,?,?,?,'sale_correction',?,?,?)",damagedMovement,product.product_id,damagedId,damaged,`مرتجع تالف لـ${invoiceReference} - مرجع التصحيح ${data.id}`,actor.id,actor.name,now);
            store.run('INSERT INTO damaged_return_lines_v1(correction_id,line_id,warehouse_id,milli_qty) VALUES(?,?,?,?)',data.id,x.lineId,damagedId,damaged);
            /*
             * Goods that came back damaged are a loss, and the only one in this correction.
             *
             * The correction already took those units out of the sale — so the invoice no longer
             * claims their revenue *or* their cost. What remains is the truth an owner needs: the
             * shop paid for those sacks and has nothing sellable to show. Without this row the loss
             * would be invisible, because from the sales side it looks as though the sale never
             * happened at all.
             *
             * The unit cost is the one stored on the invoice line, not today's average: what the
             * goods cost when they were sold is the amount that was lost.
             */
            const lostCost=store.get('SELECT unit_cost_milli_piasters AS cost FROM office_sale_line_costs_v1 WHERE sale_id=? AND line_id=?',current.record.id,x.lineId);
            recordInventoryLoss(store,{
              movementId:damagedMovement,productId:String(product.product_id),warehouseId:damagedId,
              milliQty:damaged,source:'damaged',
              unitCostMilli:lostCost&&lostCost.cost!==null&&lostCost.cost!==undefined?Number(lostCost.cost):null,
              at:now,
            });
          }
        }
      }
      store.audit(actor.id,'sales.correction',{correctionId:data.id,type,targetId});
    });}catch(e){const code=(e as Error).message;const errors:Record<string,string>={REQUEST_CANCELLED:'التصحيح ده اتوقف قبل التسجيل؛ راجع المكتب قبل إنشاء تصحيح آخر.',REQUEST_CONFLICT:'رقم العملية مستخدم لبيانات مختلفة.',NOT_FOUND:'العملية غير موجودة.',STALE:'الحساب أو التصحيحات اتغيرت؛ افتح العملية وراجعها من جديد.',LINES:'راجع أصناف التصحيح.',EMPTY:'حدد تغييرًا واحدًا على الأقل.',CASH:'المبلغ أكبر من المدفوع المتبقي في العملية.',QUANTITY:'الكمية أكبر من المسموح أو البضاعة المرتجعة أكبر من الكمية المصححة.',STOCK:'تعذر إضافة المرتجع للمخزن؛ راجع المسؤول.'};if(errors[code]){res.status(409).json({error:errors[code],code});return;}throw e;}
    if(replay){res.json({ok:true,duplicate:true,requestId:data.id});return;}
    res.status(201).json({ok:true,duplicate:false,requestId:data.id});
  });
  // Settle under the same SQLite write lock as invoice creation. An existing ID is only
  // reported as recorded, not asserted to match the locally saved request.
  router.post('/settle-rejection', (req,res) => {
    const parsed=z.object({id:z.uuid()}).strict().safeParse(req.body);
    if(!parsed.success){res.status(400).json({error:'معرّف الفاتورة غير صحيح.'});return;}
    const requestId=parsed.data.id,actor=res.locals.user;
    let state:'recorded'|'cancelled'='cancelled';
    try {store.transaction(()=>{
      if(store.get('SELECT 1 FROM office_sales_v1 WHERE id=?',requestId)){state='recorded';return;}
      const guard=store.get('SELECT actor_id FROM cancelled_sales_v1 WHERE id=?',requestId);
      if(guard){if(guard.actor_id!==actor.id)throw Error('REQUEST_CONFLICT');return;}
      store.run('INSERT INTO cancelled_sales_v1(id,actor_id,created_at) VALUES(?,?,?)',requestId,actor.id,Date.now());
      store.audit(actor.id,'sales.sale_cancelled',{saleId:requestId});
    });}catch(e){if((e as Error).message==='REQUEST_CONFLICT'){res.status(409).json({error:'رقم العملية مستخدم لحساب آخر؛ راجع المسؤول.',code:'REQUEST_CONFLICT'});return;}throw e;}
    res.json({ok:true,state,requestId});
  });
  router.post('/', (req,res) => {
    const parsed=bodySale.safeParse(req.body); if (!parsed.success) {res.status(400).json({error:'راجع العميل والمخزن والأصناف والمبالغ.'});return;}
    const data=parsed.data, request=JSON.stringify(data), actor=res.locals.user;
    const old=duplicate('office_sales_v1',data.id,request,actor.id);
    if (old) {res.status(old===1?200:409).json(old===1?{ok:true,duplicate:true,requestId:data.id}:{error:'رقم العملية مستخدم لبيانات مختلفة.',code:'REQUEST_CONFLICT'});return;}
    let replay=false;
    try {
      store.transaction(()=>{
        // Repeat the check under the database write lock: another process may have committed
        // this exact invoice after the first check but before BEGIN IMMEDIATE completed.
        const locked=duplicate('office_sales_v1',data.id,request,actor.id);
        if (locked===1) {replay=true;return;}
        if (locked===-1) throw Error('REQUEST_CONFLICT');
        if(store.get('SELECT 1 FROM cancelled_sales_v1 WHERE id=?',data.id))throw Error('REQUEST_CANCELLED');
        const customer=store.get('SELECT id,active,name,phone,governorate,district,village FROM customers WHERE id=?',data.customerId); if (!customer?.active) throw Error('CUSTOMER');
        const warehouse=store.get('SELECT id,name FROM warehouses WHERE id=? AND id NOT IN (SELECT warehouse_id FROM damaged_warehouse_v1)',data.warehouseId); if (!warehouse) throw Error('WAREHOUSE');
        if (!exact(data.paid,100)) throw Error('PRECISION');
        let lines: {productId:string;qty:number;price:number;name:string;unit:string;unitSize:string}[]=[];
        let pricedOrderTotal: number | undefined;
        let saleRep: {id:string|null;name:string} | null=null;
        if (data.orderId) {
          if(data.repId) throw Error('ORDER');
          const order=store.get("SELECT o.id,o.status,o.customer_id,o.total,o.user_id,o.recommendation,COALESCE(u.name,o.rep_name_snapshot) AS rep_name FROM orders o LEFT JOIN users u ON u.id=o.user_id WHERE o.id=? AND o.status IN ('sent','priced')",data.orderId);
          if(!order || order.customer_id!==data.customerId) throw Error('ORDER');
          if(store.get('SELECT id FROM office_sales_v1 WHERE order_id=?',data.orderId)) throw Error('ORDER_SOLD');
          // A cancelled order was taken out of the office's queue on purpose: the customer changed his
          // mind, or it was sent to the wrong customer. Invoicing it anyway would resurrect a document
          // the office already closed, and the cancellation route's own refusal (ORDER_INVOICED) only
          // guards the other direction.
          if(store.get('SELECT order_id FROM cancelled_orders_v1 WHERE order_id=?',data.orderId)) throw Error('ORDER_CANCELLED');
          saleRep={id:order.user_id === null ? null : String(order.user_id),name:String(order.rep_name)};
          const recommended=store.all('SELECT product_id AS productId,qty,price,product_name AS name,unit,unit_size AS unitSize FROM order_lines WHERE order_id=? ORDER BY position',data.orderId);
          if (order.status === 'sent' && String(order.recommendation).trim() && recommended.length === 0) {
            // Free text is never parsed into a product or a quantity. The office explicitly
            // chooses real active products, units, quantities and prices for the invoice.
            if (!data.lines.length || new Set(data.lines.map(line=>line.productId)).size!==data.lines.length) throw Error('ORDER_LINES');
            lines=data.lines.map(line=>{const product=store.get('SELECT id,name,unit,unit_size AS unitSize,active FROM products WHERE id=?',line.productId);if(!product?.active)throw Error('PRODUCT');return {...line,name:String(product.name),unit:String(product.unit),unitSize:String(product.unitSize)};});
          } else if(order.status==='priced' && !data.lines.length) {
            // Older office-priced orders remain frozen; never silently overwrite their agreement.
            if(typeof order.total!=='number' || !Number.isFinite(order.total) || Math.abs(order.total*100-Math.round(order.total*100)) >= 0.00001) throw Error('ORDER_TOTAL');
            pricedOrderTotal=cents(order.total);
            lines=recommended as typeof lines;
          } else {
            // Field quantities are recommendations, including historical priced orders. The office confirms sold
            // quantities and prices, without altering the original order or adding other products.
            if(!data.lines.length || new Set(data.lines.map(l=>l.productId)).size!==data.lines.length)throw Error('ORDER_LINES');
            const byId=new Map(recommended.map(line=>[String(line.productId),line]));
            if(data.lines.some(line=>!byId.has(line.productId)))throw Error('ORDER_LINES');
            const actual=new Map(data.lines.map(line=>[line.productId,line]));
            lines=recommended.filter(line=>actual.has(String(line.productId))).map(line=>{
              const edit=actual.get(String(line.productId))!;
              return {...edit,name:String(line.name),unit:String(line.unit),unitSize:String(line.unitSize)};
            });
          }
        } else {
          if (!data.lines.length) throw Error('PRODUCT');
          if(data.repId){const rep=store.get("SELECT id,name FROM users WHERE id=? AND role='rep' AND active=1",data.repId);if(!rep)throw Error('REP');saleRep={id:String(rep.id),name:String(rep.name)};}
          lines=data.lines.map(line=>{const product=store.get('SELECT id,name,unit,unit_size AS unitSize,active FROM products WHERE id=?',line.productId);if(!product?.active)throw Error('PRODUCT');return {...line,name:String(product.name),unit:String(product.unit),unitSize:String(product.unitSize)};});
        }
        if (!lines.length || new Set(lines.map(l=>l.productId)).size!==lines.length) throw Error('DUPLICATE_PRODUCT');
        for (const line of data.lines) if (line.productSnapshot) {
          const current = store.get('SELECT name,unit,unit_size AS unitSize FROM products WHERE id=?', line.productId);
          const expected = line.productSnapshot;
          if (!current || current.name !== expected.name || current.unit !== expected.unit || current.unitSize !== expected.unitSize) throw Error('PRODUCT_CHANGED');
        }
        // A historical order snapshots its pack. Stock is keyed by product id, so never deduct
        // a current 5-litre pack for an order and invoice that say 1 litre.
        if (data.orderId) for (const line of lines) {
          const current = store.get('SELECT unit,unit_size AS unitSize FROM products WHERE id=?', line.productId);
          if (!current || current.unit !== line.unit || current.unitSize !== line.unitSize) throw Error('ORDER_PRODUCT_CHANGED');
        }
        let total=0; const calculated=lines.map(line=>{
          if (!Number.isFinite(line.price) || line.price<0 || line.price>1_000_000_000 || !Number.isFinite(line.qty) || line.qty>100_000 || !exact(line.price,100) || !exact(line.qty,1000) || milli(line.qty)<1) throw Error('PRECISION');
          const amount=Number((BigInt(milli(line.qty))*BigInt(cents(line.price))+500n)/1000n);
          total+=amount; if(!Number.isSafeInteger(total)||total>100_000_000_000)throw Error('BIG');
          return {...line,qtyMilli:milli(line.qty),priceCents:cents(line.price),amount};
        });
        // A priced order has a previously agreed total. Never silently charge a different amount
        // because its historic whole-order rounding differs from the sales ledger's line rounding.
        if(pricedOrderTotal!==undefined && pricedOrderTotal!==total) throw Error('ORDER_TOTAL');
        const paid=cents(data.paid); if (paid>total) throw Error('PAID');
        const now=Date.now();
        store.run('INSERT INTO office_sales_v1 VALUES(?,?,?,?,?,?,?,?,?,?)',data.id,data.orderId??null,data.customerId,data.warehouseId,total,paid,actor.id,actor.name,request,now);
        store.run('INSERT INTO office_invoice_numbers_v1(sale_id) VALUES(?)',data.id);
        const invoiceNumber=Number(store.get('SELECT number FROM office_invoice_numbers_v1 WHERE sale_id=?',data.id)!.number);
        store.run('INSERT INTO office_sale_rep_v1(sale_id,rep_id,rep_name,source) VALUES(?,?,?,?)',data.id,saleRep?.id??null,saleRep?.name??'',data.orderId?'order':saleRep?'direct':'none');
        store.run('INSERT INTO office_invoice_snapshots_v1 VALUES(?,?,?,?,?,?,?,?)',data.id,customer.name,customer.phone,customer.governorate,customer.district,customer.village,warehouse.name,saleRep?.name??'');
        for (const line of calculated) {
          if (!store.get('SELECT 1 FROM warehouse_stock WHERE warehouse_id=? AND product_id=?',data.warehouseId,line.productId)) throw Error('NO_OPENING');
          if (!store.run('UPDATE warehouse_stock SET milli_qty=milli_qty-? WHERE warehouse_id=? AND product_id=? AND milli_qty>=?',line.qtyMilli,data.warehouseId,line.productId,line.qtyMilli).changes) throw Error('SHORT');
          // Batches are consumed when they exist, oldest expiry first. A shelf with no recorded
          // batches keeps selling exactly as before: the feature is additive, so every invoice
          // written before this release — and every item whose batches nobody recorded — still works.
          const batch = takeBatches(store, data.id, data.warehouseId, line.productId, line.qtyMilli, officeToday(timezone));
          if (batch === 'expired') throw Error('LOT_EXPIRED');
          if (batch === 'short') throw Error('LOT_SHORT');
          const lineId = randomUUID();
          store.run('INSERT INTO office_sales_lines_v1 VALUES(?,?,?,?,?,?,?,?,?)',lineId,data.id,line.productId,line.name,line.unit,line.unitSize,line.qtyMilli,line.priceCents,line.amount);
          /*
           * What this line cost, fixed now.
           *
           * The margin of a sale is a fact about that sale, so it is copied at confirmation the same
           * way the price is — a purchase next month must not rewrite last month's profit. A product
           * nobody has ever priced has no cost row, and the profit report says «التكلفة غير مسجلة»
           * for it instead of counting the whole line as profit.
           */
          const cost = store.get('SELECT avg_cost_milli_piasters AS cost FROM products WHERE id=?', line.productId);
          if (cost && cost.cost !== null && cost.cost !== undefined) {
            store.run('INSERT INTO office_sale_line_costs_v1(sale_id,line_id,unit_cost_milli_piasters) VALUES(?,?,?)', data.id, lineId, Number(cost.cost));
          }
          store.run("INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_id,actor_name,created_at) VALUES(?,'out',?,?,NULL,?,?,'sale',?,?,?)",randomUUID(),line.productId,data.warehouseId,line.qtyMilli,`صرف للفاتورة رقم ${invoiceNumber}`,actor.id,actor.name,now);
        }
        if(data.orderId) store.run('INSERT INTO order_invoice_notices_v1(order_id,user_id,created_at) SELECT id,user_id,? FROM orders WHERE id=? AND user_id IS NOT NULL',now,data.orderId);
        store.audit(actor.id,'sales.confirm',{saleId:data.id,customerId:data.customerId,orderId:data.orderId??null});
      });
    } catch(e) { const code=(e as Error).message; if(code==='REQUEST_CONFLICT'){res.status(409).json({error:'رقم العملية مستخدم لبيانات مختلفة.',code:'REQUEST_CONFLICT'});return;} if(code==='REQUEST_CANCELLED'){res.status(409).json({error:'الفاتورة دي اتوقفت قبل التسجيل؛ راجع المكتب قبل إنشاء فاتورة أخرى.',code:'REQUEST_CANCELLED'});return;} if (['CUSTOMER','WAREHOUSE','ORDER','ORDER_LINES','ORDER_SOLD','ORDER_CANCELLED','ORDER_TOTAL','ORDER_PRODUCT_CHANGED','PRODUCT_CHANGED','REP','PRODUCT','DUPLICATE_PRODUCT','PRECISION','NO_OPENING','SHORT','LOT_SHORT','LOT_EXPIRED','PAID','BIG'].includes(code)) {res.status(409).json({error:fail(code),code});return;} throw e; }
    if(replay){res.json({ok:true,duplicate:true,requestId:data.id});return;}
    if(data.orderId){try{onOrderSold(data.orderId);}catch(e){console.error('[sales] order notification failed',e);}}
    res.status(201).json({ok:true,duplicate:false,requestId:data.id});
  });
  // A successful seal stops even an opening request that was delayed before reaching the server.
  // A recorded ID is deliberately not asserted to match the caller's saved request.
  router.post('/opening/settle-rejection', (req,res) => {
    const parsed=z.object({id:z.uuid()}).strict().safeParse(req.body);
    if(!parsed.success){res.status(400).json({error:'معرّف المديونية غير صحيح.'});return;}
    const requestId=parsed.data.id,actor=res.locals.user;
    let state:'recorded'|'cancelled'='cancelled';
    try {store.transaction(()=>{
      if(store.get('SELECT 1 FROM office_debts_v1 WHERE id=?',requestId)){state='recorded';return;}
      const guard=store.get('SELECT actor_id FROM cancelled_openings_v1 WHERE id=?',requestId);
      if(guard){if(guard.actor_id!==actor.id)throw Error('REQUEST_CONFLICT');return;}
      store.run('INSERT INTO cancelled_openings_v1(id,actor_id,created_at) VALUES(?,?,?)',requestId,actor.id,Date.now());
      store.audit(actor.id,'sales.opening_cancelled',{openingId:requestId});
    });}catch(e){if((e as Error).message==='REQUEST_CONFLICT'){res.status(409).json({error:'رقم العملية مستخدم لحساب آخر؛ راجع المسؤول.',code:'REQUEST_CONFLICT'});return;}throw e;}
    res.json({ok:true,state,requestId});
  });
  router.post('/opening', (req,res) => {
    const parsed=bodyEntry.safeParse(req.body);if(!parsed.success){res.status(400).json({error:'اكتب المديونية بالجنيه والقرش.'});return;}
    const data=parsed.data, request=JSON.stringify(data), actor=res.locals.user, old=duplicate('office_debts_v1',data.id,request,actor.id);
    if(old){res.status(old===1?200:409).json(old===1?{ok:true,duplicate:true,requestId:data.id}:{error:'رقم العملية مستخدم لبيانات مختلفة.',code:'REQUEST_CONFLICT'});return;}
    if(!exact(data.amount,100)){res.status(400).json({error:'اكتب المديونية بالجنيه والقرش.'});return;}
    let replay=false;
    try { store.transaction(()=>{
      const locked=duplicate('office_debts_v1',data.id,request,actor.id);
      if(locked===1){replay=true;return;} if(locked===-1)throw Error('REQUEST_CONFLICT');
      if(store.get('SELECT 1 FROM cancelled_openings_v1 WHERE id=?',data.id))throw Error('REQUEST_CANCELLED');
      if(!store.get('SELECT 1 FROM customers WHERE id=? AND active=1',data.customerId))throw Error('CUSTOMER');
      if(store.get('SELECT 1 FROM office_debts_v1 WHERE customer_id=?',data.customerId))throw Error('OPENING');
      store.run('INSERT INTO office_debts_v1 VALUES(?,?,?,?,?,?,?)',data.id,data.customerId,cents(data.amount),actor.id,actor.name,request,Date.now());
      store.audit(actor.id,'sales.opening',{customerId:data.customerId});
    }); } catch(e) {const code=(e as Error).message;if(code==='REQUEST_CONFLICT'){res.status(409).json({error:'رقم العملية مستخدم لبيانات مختلفة.',code:'REQUEST_CONFLICT'});return;}if(code==='REQUEST_CANCELLED'){res.status(409).json({error:'المديونية دي اتوقفت قبل التسجيل؛ راجع المكتب قبل إنشاء مديونية أخرى.',code:'REQUEST_CANCELLED'});return;}if(['CUSTOMER','OPENING'].includes(code)){res.status(409).json({error:fail(code),code});return;}throw e;}
    if(replay){res.json({ok:true,duplicate:true,requestId:data.id});return;}
    res.status(201).json({ok:true,duplicate:false,requestId:data.id});
  });
  // Seal an unrecorded receipt ID under the same write lock as receipt creation. This is not a
  // read-only status check: after a successful seal even a delayed old request must not commit.
  // If any receipt already owns the ID, don't disclose or claim that it matches this request.
  router.post('/receipts/settle-rejection', (req,res) => {
    const parsed=z.object({id:z.uuid()}).strict().safeParse(req.body);
    if(!parsed.success){res.status(400).json({error:'معرّف الدفعة غير صحيح.'});return;}
    const requestId=parsed.data.id,actor=res.locals.user;
    let state:'recorded'|'cancelled'='cancelled';
    try {store.transaction(()=>{
      if(store.get('SELECT 1 FROM office_receipts_v1 WHERE id=?',requestId)){state='recorded';return;}
      const guard=store.get('SELECT actor_id FROM cancelled_receipts_v1 WHERE id=?',requestId);
      if(guard){if(guard.actor_id!==actor.id)throw Error('REQUEST_CONFLICT');return;}
      store.run('INSERT INTO cancelled_receipts_v1(id,actor_id,created_at) VALUES(?,?,?)',requestId,actor.id,Date.now());
      store.audit(actor.id,'sales.receipt_cancelled',{receiptId:requestId});
    });}catch(e){if((e as Error).message==='REQUEST_CONFLICT'){res.status(409).json({error:'رقم العملية مستخدم لحساب آخر؛ راجع المسؤول.',code:'REQUEST_CONFLICT'});return;}throw e;}
    res.json({ok:true,state,requestId});
  });
  router.post('/receipts', (req,res) => {
    const parsed=bodyEntry.safeParse(req.body);if(!parsed.success){res.status(400).json({error:'اكتب مبلغ الدفعة بالجنيه والقرش.'});return;}
    const data=parsed.data, request=JSON.stringify(data), actor=res.locals.user, old=duplicate('office_receipts_v1',data.id,request,actor.id);
    if(old){res.status(old===1?200:409).json(old===1?{ok:true,duplicate:true,requestId:data.id}:{error:'رقم العملية مستخدم لبيانات مختلفة.',code:'REQUEST_CONFLICT'});return;}
    if(!exact(data.amount,100)||data.amount<=0){res.status(400).json({error:'اكتب مبلغ الدفعة بالجنيه والقرش.'});return;}
    let replay=false;
    try {store.transaction(()=>{
      const locked=duplicate('office_receipts_v1',data.id,request,actor.id);
      if(locked===1){replay=true;return;} if(locked===-1)throw Error('REQUEST_CONFLICT');
      if(store.get('SELECT 1 FROM cancelled_receipts_v1 WHERE id=?',data.id))throw Error('REQUEST_CANCELLED');
      if(!store.get('SELECT 1 FROM customers WHERE id=?',data.customerId))throw Error('CUSTOMER');
      // An advance is deliberately allowed to push the balance below zero; anything else still has
      // to be money the customer actually owes.
      if(cents(data.amount)>balance(data.customerId) && data.advance!==true)throw Error('PAYMENT');
      // …but an advance still has to be plausible money. A deposit before the order exists is a
      // normal thing in this trade, so the ceiling cannot be «what he already owes» — that would
      // refuse the deposit that starts the relationship. It is what he owes, plus what the field has
      // sent him and nobody has billed, plus a generous allowance for the order he is about to place.
      // Above that the figure is a typo: a «٥٠٠٠» on a «٥٠» order would sit in his statement as a
      // credit that never existed, and nobody notices until the next statement.
      // The same rule the field-collection approval uses: one definition, two callers.
      const allowed = assertPaymentAllowed(store, data.customerId, cents(data.amount), data.advance === true, data.confirmExcess === true);
      if (!allowed.ok) throw Object.assign(new Error('OVER_CEILING'), { ceiling: allowed.ceilingPounds, ceilingPiasters: allowed.ceilingPiasters });
      if (data.confirmExcess === true && data.advance === true) {
        // The operator overrode the ceiling. Record what they overrode and by how much, so the
        // decision is attributable instead of invisible.
        // The ceiling is recomputed through the same function the check used, with the confirmation
        // off. Rebuilding it here from `balance + allowance` was a second formula that forgot the
        // unbilled orders: the audit line then reported a ceiling lower than the one the operator was
        // shown, and the number nobody re-derives is the number that drifts.
        const check = assertPaymentAllowed(store, data.customerId, cents(data.amount), true, false);
        store.audit(actor.id, 'sales.receipt.excess_confirmed', {
          receiptId: data.id, customerId: data.customerId, amountPiasters: cents(data.amount),
          ceilingPiasters: check.ok ? cents(data.amount) : check.ceilingPiasters,
        });
      }
      store.run('INSERT INTO office_receipts_v1(id,customer_id,amount_piasters,actor_id,actor_name,request_json,created_at,method) VALUES(?,?,?,?,?,?,?,?)',data.id,data.customerId,cents(data.amount),actor.id,actor.name,request,Date.now(),data.method??null);
      store.audit(actor.id,'sales.receipt',{receiptId:data.id,customerId:data.customerId,...(data.method?{method:data.method}:{}),...(data.advance?{advance:true}:{})});
    });} catch(e){const code=(e as Error).message;if(code==='REQUEST_CONFLICT'){res.status(409).json({error:'رقم العملية مستخدم لبيانات مختلفة.',code:'REQUEST_CONFLICT'});return;}if(code==='REQUEST_CANCELLED'){res.status(409).json({error:'الدفعة دي اتوقفت قبل التسجيل؛ راجع المكتب قبل إنشاء دفعة أخرى.',code:'REQUEST_CANCELLED'});return;}if(code==='OVER_CEILING'){const ceiling=(e as Error & {ceiling?:number}).ceiling;
        res.status(409).json({error:ceiling===undefined?fail(code):`المبلغ أكبر من اللي يستحقه العميل (${ceiling.toLocaleString('ar-EG')} جنيه): مديونيته الحالية + الحد المسموح للعربون. لو متأكد إنه صح، أعد الإرسال بالتأكيد.`,code:'OVER_CEILING',ceiling,confirmable:true});return;}
      if(['CUSTOMER','PAYMENT'].includes(code)){res.status(409).json({error:fail(code),code});return;}throw e;}
    if(replay){res.json({ok:true,duplicate:true,requestId:data.id});return;}
    res.status(201).json({ok:true,duplicate:false,requestId:data.id});
  });
  return router;
}
