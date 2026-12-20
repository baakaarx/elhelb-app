import { Router } from 'express';
import { hasDecimalPrecision } from './decimal.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Store } from './db.js';
import { hashPassword, verifyPassword } from './auth.js';
import { MIN_ADMIN_PASSWORD_LENGTH } from './config.js';
import { capLotsToShelf } from './stockLots.js';
import { recordInventoryLoss } from './inventoryLoss.js';

const name = z.string().trim().min(2).max(120);
const id = z.string().trim().min(1).max(64);
const productFields = z.object({ name, category: z.enum(['fertilizer', 'pesticide', 'other']), unit: z.string().trim().min(1).max(40), unitSize: z.string().trim().max(60).default('') }).strict();

/** مخازن مستقلة؛ الحركات تحفظ بالكسر بالألف، وتُنفَّذ كلها في معاملة واحدة. */
/**
 * «رقم التشغيلة والصلاحية» across a transfer.
 *
 * A transfer is not a sale: nothing is consumed, the goods only move. But the batch and the date must
 * move with them, or the destination shelf would hold stock with no lot — and the source would claim
 * to still have goods it no longer holds. Quantities are copied oldest-expiry-first, exactly the
 * order a sale would have taken them, so the two features agree about which unit is which.
 *
 * Goods that had a batch travel as that same batch number; they are the same physical cartons.
 */
function transferBatches(store: Store, from: string, to: string, productId: string, milliQty: number, now: number): void {
  if (from === to) return;
  const lots = store.all(`SELECT l.id,l.batch,l.expires_on AS expiresOn,
      l.milli_qty - COALESCE((SELECT SUM(t.milli_qty) FROM stock_lot_takes_v1 t WHERE t.lot_id=l.id),0) AS left
    FROM stock_lots_v1 l WHERE l.warehouse_id=? AND l.product_id=?
    ORDER BY (l.expires_on IS NULL), l.expires_on, l.created_at`, from, productId) as Array<{ id:string;batch:string;expiresOn:string|null;left:number }>;
  if (lots.length === 0) return;
  let remaining = milliQty;
  for (const lot of lots) {
    if (remaining <= 0) break;
    const available = Number(lot.left);
    if (available <= 0) continue;
    const move = Math.min(available, remaining);
    // Take the units out of the source lot, then open — or top up — the same batch at the destination.
    store.run('INSERT INTO stock_lot_takes_v1(sale_id,lot_id,milli_qty,created_at) VALUES(?,?,?,?) ON CONFLICT(sale_id,lot_id) DO UPDATE SET milli_qty=milli_qty+excluded.milli_qty', `transfer:${to}:${now}`, lot.id, move, now);
    const existing = store.get('SELECT id FROM stock_lots_v1 WHERE warehouse_id=? AND product_id=? AND batch=? AND expires_on IS ?', to, productId, lot.batch, lot.expiresOn) as { id: string } | undefined;
    if (existing) store.run('UPDATE stock_lots_v1 SET milli_qty=milli_qty+? WHERE id=?', move, existing.id);
    else store.run('INSERT INTO stock_lots_v1(id,warehouse_id,product_id,batch,expires_on,movement_id,milli_qty,created_at) VALUES(?,?,?,?,?,NULL,?,?)', randomUUID(), to, productId, lot.batch, lot.expiresOn, move, now);
    remaining -= move;
  }
  // More than the recorded batches: the difference travels with no batch, the same answer the shelf
  // already gives for an item that was never batched.
}

export function createWarehouseRouter(store: Store) {
  const router = Router();
  router.use((req, res, next) => {
    // The one screen a field engineer may read: live availability, checked before he writes an
    // order. It is a read of what the office already sees — no quantity, no movement, no price
    // leaves his hands — so it passes the guard that keeps the rest of this router office-only.
    if (req.path === '/available') { next(); return; }
    if (res.locals.user.role !== 'admin') { res.status(403).json({ error: 'المخازن لحسابات المكتب والمخازن فقط.' }); return; }
    next();
  });
  const warehouseHasUpdatedAt = store.hasColumn('warehouses', 'updated_at');
  const legacyColumns = store.columns('stock_movements');
  const legacyHistory = legacyColumns.size > 0 && !['id','kind','product_id','from_warehouse_id','to_warehouse_id','milli_qty','note','actor_id','actor_name','created_at'].every(column => legacyColumns.has(column)) && !!store.get('SELECT 1 FROM stock_movements LIMIT 1');
  const product = (productId: string) => store.get('SELECT id,name,category,unit,unit_size AS unitSize,active,min_milli_qty AS minMilli FROM products WHERE id=?', productId);
  router.get('/products', (_req, res) => {
    const products = store.all('SELECT id,name,category,unit,unit_size AS unitSize,active,min_milli_qty AS minMilli FROM products ORDER BY active DESC,name COLLATE NOCASE');
    res.json({ products: products.map(p => ({ ...p, active: !!p.active, minQty: p.minMilli == null ? null : Number(p.minMilli) / 1000 })) });
  });
  router.post('/products', (req, res) => {
    const parsed = productFields.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'اكتب اسم الصنف ونوعه ووحدته بشكل صحيح.' }); return; }
    const p = parsed.data;
    if (store.get("SELECT id FROM products WHERE name COLLATE NOCASE=? AND unit COLLATE NOCASE=? AND (trim(unit_size)='' OR ?='' OR unit_size COLLATE NOCASE=?)", p.name, p.unit, p.unitSize, p.unitSize)) { res.status(409).json({ error: 'الصنف بنفس الوحدة والعبوة موجود، أو حجم العبوة غير محدد؛ راجع الصنف الموجود.' }); return; }
    const productId = randomUUID(), now = Date.now();
    try { store.transaction(() => {
      store.run('INSERT INTO products(id,name,category,unit,unit_size,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', productId,p.name,p.category,p.unit,p.unitSize,now,now);
      store.audit(res.locals.user.id, 'warehouse.product.create', { productId });
    }); } catch(e) {if (/PRODUCT_PACK_CONFLICT|UNIQUE/.test(String(e))) {res.status(409).json({error:'الصنف بنفس الوحدة والعبوة موجود، أو حجم العبوة غير محدد؛ راجع الصنف الموجود.'});return;} throw e;}
    res.status(201).json({ product: product(productId) });
  });
  router.patch('/products/:id', (req, res) => {
    const current = product(String(req.params.id));
    if (!current) { res.status(404).json({ error: 'الصنف غير موجود.' }); return; }
    const parsed = z.object({ name:name.optional(), category:z.enum(['fertilizer','pesticide','other']).optional(), unit:z.string().trim().min(1).max(40).optional(), unitSize:z.string().trim().max(60).optional(), active:z.boolean().optional(),
      // The reorder point, in the item's own unit. `null` clears it back to the default.
      minQty:z.number().min(0).max(1_000_000).nullable().optional() }).strict().safeParse(req.body);
    if (!parsed.success || !Object.keys(parsed.data).length) { res.status(400).json({ error: 'بيانات الصنف غير صحيحة.' }); return; }
    const p = parsed.data;
    if ((p.unit !== undefined && p.unit !== current.unit || p.unitSize !== undefined && p.unitSize !== current.unitSize)
      && store.get('SELECT 1 AS x FROM warehouse_stock WHERE product_id=? LIMIT 1', current.id)) {
      res.status(409).json({ error: 'الصنف له رصيد مسجّل؛ تغيير الوحدة أو العبوة يغيّر معنى الرصيد. أضف صنفًا جديدًا بدلًا من ذلك.' }); return;
    }
    const nextName = p.name ?? current.name, unit = p.unit ?? current.unit, unitSize = p.unitSize ?? current.unitSize;
    if (store.get("SELECT id FROM products WHERE name COLLATE NOCASE=? AND unit COLLATE NOCASE=? AND (trim(unit_size)='' OR ?='' OR unit_size COLLATE NOCASE=?) AND id<>?", nextName, unit, unitSize, unitSize, current.id)) { res.status(409).json({ error: 'الصنف بنفس الوحدة والعبوة موجود، أو حجم العبوة غير محدد؛ راجع الصنف الموجود.' }); return; }
    try { store.transaction(() => {
      const locked = product(String(current.id));
      if (!locked) throw new Error('PRODUCT_MISSING');
      const lockedUnit = p.unit ?? locked.unit, lockedSize = p.unitSize ?? locked.unitSize;
      if ((lockedUnit !== locked.unit || lockedSize !== locked.unitSize) && store.get('SELECT 1 FROM warehouse_stock WHERE product_id=? LIMIT 1', current.id)) throw new Error('PRODUCT_HAS_STOCK');
      // `minQty` is stored in thousandths like every other quantity; undefined leaves it alone and
      // null clears it back to the shared default.
      // A row read before the column existed comes back `undefined`, which SQLite refuses to bind;
      // the two are the same meaning here, so it is normalised to null.
      // `product()` projects `min_milli_qty AS minMilli`, so the row has no `min_milli_qty` key at
      // all: reading it always gave undefined and any edit silently wiped the low-stock limit.
      const minMilli = p.minQty === undefined ? (locked.minMilli ?? null) : p.minQty === null ? null : Math.round(p.minQty * 1000);
      store.run('UPDATE products SET name=?,category=?,unit=?,unit_size=?,active=?,min_milli_qty=?,updated_at=? WHERE id=?', p.name ?? locked.name, p.category ?? locked.category, lockedUnit, lockedSize, p.active === undefined ? locked.active : Number(p.active), minMilli, Date.now(), current.id);
      store.audit(res.locals.user.id, 'warehouse.product.update', { productId: current.id });
    }); } catch(e) {
      if ((e as Error).message === 'PRODUCT_MISSING') {res.status(404).json({error:'الصنف غير موجود.'});return;}
      if ((e as Error).message === 'PRODUCT_HAS_STOCK') {res.status(409).json({error:'الصنف له رصيد مسجّل؛ تغيير الوحدة أو العبوة يغيّر معنى الرصيد. أضف صنفًا جديدًا بدلًا من ذلك.'});return;}
      if (/PRODUCT_PACK_CONFLICT|UNIQUE/.test(String(e))) {res.status(409).json({error:'الصنف بنفس الوحدة والعبوة موجود، أو حجم العبوة غير محدد؛ راجع الصنف الموجود.'});return;} throw e;
    }
    res.json({ product: product(String(current.id)) });
  });
  // Fence an identity only while holding the same write lock as both stock entry routes.
  // An existing identity is not proof that its content matches the pending request.
  router.post('/settle-rejection',(req,res)=>{
    const parsed=z.object({id:z.uuid()}).strict().safeParse(req.body);
    if(!parsed.success){res.status(400).json({error:'معرّف الحركة غير صحيح.'});return;}
    const requestId=parsed.data.id,actor=res.locals.user;
    let state:'recorded'|'cancelled'='cancelled';
    try{store.transaction(()=>{
      if(store.get('SELECT 1 FROM inventory_movements WHERE id=?',requestId) || store.get('SELECT 1 FROM warehouse_item_requests_v1 WHERE id=?',requestId)){state='recorded';return;}
      const guard=store.get('SELECT actor_id FROM cancelled_warehouse_requests_v1 WHERE id=?',requestId);
      if(guard){if(guard.actor_id!==actor.id)throw Error('REQUEST_CONFLICT');return;}
      store.run('INSERT INTO cancelled_warehouse_requests_v1(id,actor_id,created_at) VALUES(?,?,?)',requestId,actor.id,Date.now());
      store.audit(actor.id,'warehouse.request_cancelled',{requestId});
    });}catch(e){if((e as Error).message==='REQUEST_CONFLICT'){res.status(409).json({error:'رقم العملية مستخدم لحساب آخر؛ راجع المسؤول.',code:'REQUEST_CONFLICT'});return;}throw e;}
    res.json({ok:true,state,requestId});
  });
  // Create a catalogue item and its first balance together, in the explicitly chosen warehouse.
  // A persisted request ID makes a retry after a lost response safe.
  router.post('/stock-items', (req, res) => {
    const schema = z.object({ id:z.uuid(), warehouseId:id, product:productFields, qty:z.number().nonnegative().max(1_000_000_000) }).strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success || !hasDecimalPrecision(parsed.success ? parsed.data.qty : 0, 3)) { res.status(400).json({ error:'راجع بيانات الصنف والرصيد؛ الكمية تقبل ٣ أرقام عشرية.' }); return; }
    const data=parsed.data, request=JSON.stringify(data), actor=res.locals.user;
    const p=data.product, productId=randomUUID(), now=Date.now(), milli=Math.round(data.qty*1000);
    let previousProductId: string | null = null;
    try {
      store.transaction(()=>{
        // Check only after acquiring the write lock: another server process may have committed
        // the same request while this one was waiting for BEGIN IMMEDIATE.
        if(store.get('SELECT 1 FROM cancelled_warehouse_requests_v1 WHERE id=?',data.id))throw Error('REQUEST_CANCELLED');
        const old=store.get('SELECT actor_id,request_json,product_id FROM warehouse_item_requests_v1 WHERE id=?',data.id);
        if (old) {
          if (old.actor_id!==actor.id || old.request_json!==request) throw Error('REQUEST_CONFLICT');
          previousProductId=String(old.product_id);return;
        }
        if(!store.get('SELECT id FROM warehouses WHERE id=?',data.warehouseId)) throw Error('WAREHOUSE');
        if(store.get('SELECT 1 FROM damaged_warehouse_v1 WHERE warehouse_id=?',data.warehouseId)) throw Error('DAMAGED_READ_ONLY');
        if(store.get("SELECT id FROM products WHERE name COLLATE NOCASE=? AND unit COLLATE NOCASE=? AND (trim(unit_size)='' OR ?='' OR unit_size COLLATE NOCASE=?)",p.name,p.unit,p.unitSize,p.unitSize)) throw Error('PRODUCT_PACK_CONFLICT');
        store.run('INSERT INTO products(id,name,category,unit,unit_size,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',productId,p.name,p.category,p.unit,p.unitSize,now,now);
        store.run('INSERT INTO warehouse_stock(warehouse_id,product_id,milli_qty) VALUES(?,?,?)',data.warehouseId,productId,milli);
        store.run("INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_id,actor_name,created_at) VALUES(?,'opening',?,NULL,?,?, '','opening',?,?,?)",data.id,productId,data.warehouseId,milli,actor.id,actor.name,now);
        store.run('INSERT INTO warehouse_item_requests_v1(id,actor_id,request_json,product_id) VALUES(?,?,?,?)',data.id,actor.id,request,productId);
        store.audit(actor.id,'warehouse.product.create',{productId,warehouseId:data.warehouseId});
      });
    } catch(e) {
      if ((e as Error).message==='REQUEST_CANCELLED') {res.status(409).json({error:'العملية دي اتوقفت قبل التسجيل؛ راجع المخزن قبل المحاولة.',code:'REQUEST_CANCELLED'});return;}
      if ((e as Error).message==='WAREHOUSE') {res.status(400).json({error:'اختار مخزن موجود.'});return;}
      if ((e as Error).message==='DAMAGED_READ_ONLY') {res.status(409).json({error:'مخزن التالف للعرض واستقبال المرتجعات المسجلة على الفواتير فقط.',code:'DAMAGED_READ_ONLY'});return;}
      if ((e as Error).message==='REQUEST_CONFLICT') {res.status(409).json({error:'رقم العملية مستخدم لبيانات مختلفة.',code:'REQUEST_CONFLICT'});return;}
      if (/PRODUCT_PACK_CONFLICT|UNIQUE/.test(String(e))) {res.status(409).json({error:'الصنف بنفس العبوة موجود بالفعل. اختاره لتسجيل رصيده في المخزن ده.'});return;}
      throw e;
    }
    res.status(previousProductId ? 200 : 201).json({ok:true,duplicate:!!previousProductId,requestId:data.id,productId:previousProductId ?? productId});
  });
  /**
   * What the shelf holds, summed across the warehouses the office still counts — the number the
   * field engineer reads before he writes an order. Live by construction (no cache headers to
   * stale, no client copy to drift): one query against the same balances the office screens show,
   * minus the damaged warehouse, zero and inactive items. Read-only for every signed-in role.
   */
  router.get('/available', (_req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const rows = store.all(`SELECT p.id,p.name,p.category,p.unit,p.unit_size AS unitSize,SUM(s.milli_qty) AS milliQty
      FROM warehouse_stock s
      JOIN products p ON p.id=s.product_id
      JOIN warehouses w ON w.id=s.warehouse_id
      WHERE p.active=1 AND w.id NOT IN (SELECT warehouse_id FROM damaged_warehouse_v1)
      GROUP BY p.id HAVING SUM(s.milli_qty)>0
      ORDER BY p.name COLLATE NOCASE,p.id`) as Array<{ id: string; name: string; category: string; unit: string; unitSize: string; milliQty: number }>;
    res.json({ items: rows.map(row => ({ id: row.id, name: row.name, category: row.category, unit: row.unit, unitSize: row.unitSize, qty: Number(row.milliQty) / 1000 })) });
  });
  router.get('/low-stock', (_req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    // The reorder point belongs to the item: 100 kg of fertiliser and 100 bottles of pesticide are
    // not the same shortage. An item that has not been given one keeps the old «less than 100»
    // default, so an untouched catalogue reads exactly as it did before.
    const rows=store.all(`SELECT w.id AS warehouseId,w.name AS warehouseName,p.id AS productId,p.name AS productName,p.unit,p.unit_size AS unitSize,s.milli_qty AS qty,
      COALESCE(p.min_milli_qty,100000) AS minMilli
      FROM warehouse_stock s JOIN warehouses w ON w.id=s.warehouse_id JOIN products p ON p.id=s.product_id
      WHERE p.active=1 AND s.milli_qty<COALESCE(p.min_milli_qty,100000) AND w.id NOT IN (SELECT warehouse_id FROM damaged_warehouse_v1) ORDER BY w.name COLLATE NOCASE,p.name COLLATE NOCASE,p.id`);
    res.json({items:rows.map(row=>({...row,qty:Number(row.qty)/1000,minQty:Number(row.minMilli)/1000}))});
  });
  router.get('/warehouses', (_req, res) => {
    res.json({ warehouses: store.all('SELECT id,name,created_at AS createdAt,EXISTS(SELECT 1 FROM damaged_warehouse_v1 d WHERE d.warehouse_id=warehouses.id) AS damaged FROM warehouses ORDER BY name COLLATE NOCASE').map(w=>({...w,damaged:!!w.damaged})), legacyHistory });
  });
  router.post('/warehouses', (req, res) => {
    const parsed = z.object({ name }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'اكتب اسم المخزن.' }); return; }
    if (store.get('SELECT id FROM warehouses WHERE name=? COLLATE NOCASE', parsed.data.name)) { res.status(409).json({ error: 'اسم المخزن موجود بالفعل.' }); return; }
    const warehouseId = randomUUID();
    const now = Date.now();
    let exists = false;
    store.transaction(() => {
      if (store.get('SELECT id FROM warehouses WHERE name=? COLLATE NOCASE', parsed.data.name)) { exists = true; return; }
      if (warehouseHasUpdatedAt) store.run('INSERT INTO warehouses(id,name,created_at,updated_at) VALUES (?,?,?,?)', warehouseId, parsed.data.name, now, now);
      else store.run('INSERT INTO warehouses(id,name,created_at) VALUES (?,?,?)', warehouseId, parsed.data.name, now);
      store.audit(res.locals.user.id, 'warehouse.create', { warehouseId, name: parsed.data.name });
    });
    if (exists) { res.status(409).json({ error: 'اسم المخزن موجود بالفعل.' }); return; }
    res.status(201).json({ warehouse: store.get('SELECT id,name FROM warehouses WHERE id=?', warehouseId) });
  });
  router.get('/stock', (req, res) => {
    const warehouseId = String(req.query.warehouseId || '');
    if (!store.get('SELECT id FROM warehouses WHERE id=?', warehouseId)) { res.status(404).json({ error: 'المخزن غير موجود.' }); return; }
    const rows = store.all(`SELECT p.id,p.name,p.category,p.unit,p.unit_size AS unitSize,p.active, s.milli_qty AS milliQty
      FROM products p LEFT JOIN warehouse_stock s ON s.product_id=p.id AND s.warehouse_id=? ORDER BY p.active DESC,p.name COLLATE NOCASE`, warehouseId);
    res.json({ stock: rows.map(p => ({ id:p.id,name:p.name,category:p.category,unit:p.unit,unitSize:p.unitSize,active:!!p.active,qty:p.milliQty === null ? null : Number(p.milliQty)/1000 })) });
  });
  router.get('/movements', (req, res) => {
    const warehouseId = typeof req.query.warehouseId === 'string' ? req.query.warehouseId : '';
    const where = warehouseId ? 'WHERE m.from_warehouse_id=? OR m.to_warehouse_id=?' : '';
    const rows = store.all(`SELECT m.id,m.kind,m.milli_qty AS milliQty,m.note,m.actor_name AS actorName,m.created_at AS createdAt,
      p.name AS productName,p.unit,p.unit_size AS unitSize,fw.name AS fromName,tw.name AS toName
      FROM inventory_movements m JOIN products p ON p.id=m.product_id
      LEFT JOIN warehouses fw ON fw.id=m.from_warehouse_id LEFT JOIN warehouses tw ON tw.id=m.to_warehouse_id
      ${where} ORDER BY m.created_at DESC,m.rowid DESC LIMIT 200`, ...(warehouseId ? [warehouseId, warehouseId] : []));
    res.json({ movements: rows.map(({ milliQty, ...r }) => ({ ...r, qty: Number(milliQty)/1000 })) });
  });
  router.post('/movements', (req, res) => {
    const schema = z.object({ id: z.uuid(), kind: z.enum(['opening','in','out','transfer']), productId:id,
      // Old tabs and saved pending requests do not have this field; new screens send the item
      // the operator saw, so an opening balance cannot be recorded against a changed pack.
      productSnapshot:z.object({name:z.string().max(120),unit:z.string().max(40),unitSize:z.string().max(60),active:z.boolean()}).strict().optional(),
      fromWarehouseId:id.optional(), toWarehouseId:id.optional(), qty:z.number().nonnegative().max(1_000_000_000), note:z.string().trim().max(500).default('') }).strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'بيانات حركة المخزون غير صحيحة.' }); return; }
    const m = parsed.data, scaled = m.qty * 1000, milli = Math.round(scaled);
    const from = m.kind === 'in' || m.kind === 'opening' ? null : m.fromWarehouseId ?? null, to = m.kind === 'out' ? null : m.toWarehouseId ?? null;
    if ((m.kind !== 'in' && m.kind !== 'opening' && !from) || (m.kind !== 'out' && !to) || (from && to && from === to) || ((m.kind === 'in' || m.kind === 'opening') && m.fromWarehouseId) || (m.kind === 'out' && m.toWarehouseId)) { res.status(400).json({ error: 'اختار مخازن الحركة بشكل صحيح.' }); return; }
    const duplicate = () => {
      const existing = store.get('SELECT * FROM inventory_movements WHERE id=?', m.id);
      if (!existing) return 0;
      return existing.actor_id === res.locals.user.id && existing.kind === m.kind && existing.product_id === m.productId
        && existing.from_warehouse_id === from && existing.to_warehouse_id === to && Number(existing.milli_qty) === milli && existing.note === m.note ? 1 : -1;
    };
    const existing = duplicate();
    if (existing) { res.status(existing === 1 ? 200 : 409).json(existing === 1 ? {ok:true, duplicate:true, requestId:m.id} : {error:'معرّف الحركة مستخدم لبيانات مختلفة.',code:'REQUEST_CONFLICT'}); return; }
    // Also check early so a saved fence remains confirmable even if referenced data changed.
    // The authoritative check is repeated under the write lock below.
    if (store.get('SELECT 1 FROM cancelled_warehouse_requests_v1 WHERE id=?',m.id)) {res.status(409).json({error:'الحركة دي اتوقفت قبل التسجيل؛ راجع المخزن قبل المحاولة.',code:'REQUEST_CANCELLED'});return;}
    // Older clients could submit excess precision; a recorded movement remains retryable above.
    if (!hasDecimalPrecision(m.qty,3)) { res.status(400).json({ error: 'الكمية تقبل لحد ٣ أرقام بعد العلامة العشرية.' }); return; }
    if (m.kind !== 'opening' && milli < 1) { res.status(400).json({ error: 'اكتب كمية أكبر من صفر للحركة؛ الصفر مسموح للرصيد الافتتاحي فقط.' }); return; }
    const item = product(m.productId);
    if (!item) { res.status(400).json({ error: 'الصنف غير موجود.' }); return; }
    if ((from && !store.get('SELECT id FROM warehouses WHERE id=?', from)) || (to && !store.get('SELECT id FROM warehouses WHERE id=?', to))) { res.status(400).json({ error: 'المخزن غير موجود.' }); return; }
    let replay = false;
    try {
      store.transaction(() => {
        // Another process can commit the request or fence after the initial check but before this lock.
        if(store.get('SELECT 1 FROM cancelled_warehouse_requests_v1 WHERE id=?',m.id))throw Error('REQUEST_CANCELLED');
        const previous = duplicate();
        if (previous === 1) { replay = true; return; }
        if (previous === -1) throw new Error('REQUEST_CONFLICT');
        const lockedProduct = product(m.productId);
        if (!lockedProduct) throw new Error('PRODUCT_MISSING');
        if (m.productSnapshot && (lockedProduct.name !== m.productSnapshot.name || lockedProduct.unit !== m.productSnapshot.unit
          || lockedProduct.unitSize !== m.productSnapshot.unitSize || Boolean(lockedProduct.active) !== m.productSnapshot.active)) throw new Error('PRODUCT_CHANGED');
        // No ordinary movements until an explicit damaged-stock policy is adopted.
        if (store.get('SELECT 1 FROM damaged_warehouse_v1 WHERE warehouse_id=? OR warehouse_id=?',from,to)) throw new Error('DAMAGED_READ_ONLY');
        if (m.kind === 'opening') {
          if (store.get('SELECT 1 FROM warehouse_stock WHERE warehouse_id=? AND product_id=?', to, m.productId)) throw new Error('STOCK_INITIALIZED');
          store.run('INSERT INTO warehouse_stock(warehouse_id,product_id,milli_qty) VALUES (?,?,?)', to, m.productId, milli);
        } else {
          for (const warehouseId of [from, to].filter(Boolean)) {
            if (!store.get('SELECT 1 FROM warehouse_stock WHERE warehouse_id=? AND product_id=?', warehouseId, m.productId)) throw new Error('STOCK_NOT_INITIALIZED');
          }
        }
        if (from) {
          const result = store.run('UPDATE warehouse_stock SET milli_qty=milli_qty-? WHERE warehouse_id=? AND product_id=? AND milli_qty>=?', milli, from, m.productId, milli);
          if (!result.changes) throw new Error('INSUFFICIENT_STOCK');
          // Only a decrease needs this. A transfer already moves its batches, and an increase has
          // nothing to cap; anything else that took stock out left the batches overstated.
          if (m.kind !== 'transfer') capLotsToShelf(store, from, m.productId, m.id);
        }
        if (to && m.kind !== 'opening' && Number(store.get('SELECT milli_qty FROM warehouse_stock WHERE warehouse_id=? AND product_id=?',to,m.productId)!.milli_qty) > Number.MAX_SAFE_INTEGER-milli) throw new Error('STOCK_LIMIT');
        if (to && m.kind !== 'opening') store.run('INSERT INTO warehouse_stock(warehouse_id,product_id,milli_qty) VALUES (?,?,?) ON CONFLICT(warehouse_id,product_id) DO UPDATE SET milli_qty=milli_qty+excluded.milli_qty', to, m.productId, milli);
        store.run('INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_id,actor_name,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', m.id,m.kind,m.productId,from,to,milli,m.note,
      // The operator's own entry is the only movement typed by hand, so its source is the kind
      // itself — unless it is an `out`, which is a write-down with no other explanation.
      m.kind === 'out' ? 'manual' : (m.kind === 'in' ? 'in' : m.kind), res.locals.user.id,res.locals.user.name,Date.now());
        // A transfer moves goods, so their batches and dates move with them.
        if (m.kind === 'transfer' && from && to) transferBatches(store, from, to, m.productId, milli, Date.now());
        /*
         * A write-off is money leaving the shop, and until now it left no record of how much.
         *
         * `out` is the operator's own entry with a note — a sack dropped, a bottle broken, stock
         * given away. Only this kind produces a loss row: a transfer moves goods between shelves and
         * an `in` adds them, so neither is a loss, and an opening balance is not either.
         */
        if (m.kind === 'out' && from) {
          recordInventoryLoss(store, { movementId: m.id, productId: m.productId, warehouseId: from, milliQty: milli, source: 'manual' });
        }
        store.audit(res.locals.user.id, 'warehouse.movement', { movementId:m.id, kind:m.kind, productId:m.productId, from, to, qty:m.qty });
      });
    } catch (e) {
      if ((e as Error).message === 'REQUEST_CANCELLED') { res.status(409).json({ error:'الحركة دي اتوقفت قبل التسجيل؛ راجع المخزن قبل المحاولة.',code:'REQUEST_CANCELLED' });return; }
      if ((e as Error).message === 'REQUEST_CONFLICT') { res.status(409).json({ error: 'معرّف الحركة مستخدم لبيانات مختلفة.', code:'REQUEST_CONFLICT' }); return; }
      if ((e as Error).message === 'PRODUCT_MISSING') { res.status(404).json({ error: 'الصنف غير موجود.' }); return; }
      if ((e as Error).message === 'PRODUCT_CHANGED') { res.status(409).json({ error: 'بيانات الصنف اتغيرت. الحركة لم تُسجّل؛ حدّث الأرصدة وراجع الاسم والوحدة والعبوة قبل المحاولة.', code:'PRODUCT_CHANGED' }); return; }
      if ((e as Error).message === 'DAMAGED_READ_ONLY') { res.status(409).json({ error: 'مخزن التالف للعرض واستقبال المرتجعات المسجلة على الفواتير فقط؛ لا تتاح له حركة عادية.', code:'DAMAGED_READ_ONLY' }); return; }
      if ((e as Error).message === 'STOCK_INITIALIZED') { res.status(409).json({ error: 'الرصيد الافتتاحي اتسجل قبل كده.' }); return; }
      if ((e as Error).message === 'STOCK_NOT_INITIALIZED') { res.status(409).json({ error: 'سجّل الرصيد الافتتاحي للصنف في كل مخزن للحركة الأول.' }); return; }
      if ((e as Error).message === 'STOCK_LIMIT') { res.status(409).json({ error: 'الرصيد أكبر من الحد الآمن للتسجيل. راجع المسؤول.', code:'STOCK_LIMIT' }); return; }
      if ((e as Error).message === 'INSUFFICIENT_STOCK') { res.status(409).json({ error: 'الكمية أكبر من الرصيد المتاح في المخزن.', code:'INSUFFICIENT_STOCK' }); return; }
      throw e;
    }
    if (replay) { res.json({ok:true, duplicate:true, requestId:m.id}); return; }
    res.status(201).json({ ok:true, duplicate:false, requestId:m.id });
  });
  return router;
}

/** حساب المبيعات مدير كامل، وحساب المخازن معزول في جميع واجهات API. */
export function createStaffRouter(store: Store, disconnectUser: (id: string) => void) {
  const router = Router();
  /**
   * Who may see the account list, and who may change it.
   *
   * `access_scope` is stored, but until now every admin — a sales clerk included — could list
   * every account, and `PATCH /:id` let any of them set another admin's password with no proof
   * of identity. One leaked clerk password was therefore a full takeover of the owner's account,
   * which the review reproduced end to end. The oldest active full-scope account is treated as
   * the owner: it alone manages accounts, and it alone can hand the role on.
   */
  const ownerOf = () => String(store.get("SELECT id FROM users WHERE role='admin' AND active=1 AND access_scope='full' ORDER BY created_at,rowid LIMIT 1")?.id ?? '');
  const isOwner = (userId: string) => ownerOf() === userId;
  router.get('/', (_req, res) => {
    const userId = String(res.locals.user.id), owner = isOwner(userId);
    const staff = owner
      ? store.all("SELECT id,name,email,access_scope AS accessScope,active,created_at AS createdAt FROM users WHERE role='admin' ORDER BY created_at DESC")
      : store.all("SELECT id,name,email,access_scope AS accessScope,active,created_at AS createdAt FROM users WHERE id=?", userId);
    res.json({ staff: staff.map(u => ({ ...u, active: !!u.active })), minimumPasswordLength: MIN_ADMIN_PASSWORD_LENGTH, canManage: owner });
  });
  router.post('/', (req,res) => {
    if (!isOwner(String(res.locals.user.id))) { res.status(403).json({ error:'إدارة الحسابات لصاحب الحساب الأساسي فقط.', code:'NOT_OWNER' }); return; }
    const parsed = z.object({ name, email:z.email().trim().toLowerCase(), password:z.string().min(MIN_ADMIN_PASSWORD_LENGTH).max(200), accessScope:z.enum(['full','warehouse']) }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error:`اكتب الاسم والبريد وكلمة مرور من ${MIN_ADMIN_PASSWORD_LENGTH} حرفًا على الأقل، واختار نوع الحساب.` }); return; }
    const u = parsed.data;
    if (store.get('SELECT id FROM users WHERE email=?', u.email)) { res.status(409).json({ error:'البريد مستخدم بالفعل.' }); return; }
    const userId = randomUUID(), passwordHash = hashPassword(u.password);
    let emailTaken = false;
    store.transaction(() => {
      if (store.get('SELECT id FROM users WHERE email=?', u.email)) { emailTaken = true; return; }
      store.run("INSERT INTO users(id,name,email,password_hash,role,access_scope,created_at) VALUES (?,?,?,?,'admin',?,?)", userId,u.name,u.email,passwordHash,u.accessScope,Date.now());
      store.audit(res.locals.user.id,'staff.create',{ userId,accessScope:u.accessScope });
    });
    if (emailTaken) { res.status(409).json({ error:'البريد مستخدم بالفعل.' }); return; }
    res.status(201).json({ user:{ id:userId,name:u.name,email:u.email,accessScope:u.accessScope } });
  });
  router.patch('/:id', (req,res) => {
    const actor = String(res.locals.user.id);
    if (!isOwner(actor)) { res.status(403).json({ error:'إدارة الحسابات لصاحب الحساب الأساسي فقط.', code:'NOT_OWNER' }); return; }
    const target = store.get("SELECT id,name,role,access_scope,active FROM users WHERE id=? AND role='admin'", String(req.params.id));
    if (!target) { res.status(404).json({ error:'الحساب غير موجود.' }); return; }
    const parsed = z.object({ active:z.boolean().optional(), password:z.string().min(MIN_ADMIN_PASSWORD_LENGTH).max(200).optional(), currentPassword:z.string().max(200).optional() }).strict().safeParse(req.body);
    if (!parsed.success || !Object.keys(parsed.data).length) { res.status(400).json({ error:'بيانات الحساب غير صحيحة.' }); return; }
    // A stolen session, or an unlocked laptop, must not be enough to take the account over: even
    // the owner proves the password he is signed in with. Local passwords are the only factor
    // that works for every deployment; an OAuth-only account has none to ask for, so it is let
    // through on its session — the provider already answered who it is.
    const actorRow = store.get('SELECT password_hash AS hash,oauth_provider AS provider FROM users WHERE id=?', actor)!;
    const hasLocalPassword = !String(actorRow.hash || '').startsWith('oauth:');
    if (parsed.data.password !== undefined && hasLocalPassword) {
      const given = typeof parsed.data.currentPassword === 'string' ? parsed.data.currentPassword : '';
      if (!given || !verifyPassword(given, String(actorRow.hash))) {
        res.status(403).json({ error:'اكتب كلمة المرور الحالية لحسابك قبل تغيير كلمة مرور أي حساب.', code:'CURRENT_PASSWORD_REQUIRED' }); return;
      }
    }
    if (parsed.data.active === false && target.id === res.locals.user.id) { res.status(409).json({error:'ما ينفعش توقف حسابك الحالي.'}); return; }
    if (parsed.data.active === false && target.active && target.access_scope === 'full' && Number(store.get("SELECT COUNT(*) AS c FROM users WHERE role='admin' AND access_scope='full' AND active=1")?.c || 0) <= 1) { res.status(409).json({error:'لازم يفضل حساب مبيعات أو مدير شغّال.'}); return; }
    let lastAdmin = false, missing = false;
    store.transaction(() => {
      const locked = store.get("SELECT active,access_scope FROM users WHERE id=? AND role='admin'", target.id);
      if (!locked) { missing = true; return; }
      if (parsed.data.active === false && locked.active && locked.access_scope === 'full'
          && Number(store.get("SELECT COUNT(*) AS c FROM users WHERE role='admin' AND access_scope='full' AND active=1")?.c || 0) <= 1) { lastAdmin = true; return; }
      if (parsed.data.active !== undefined) store.run('UPDATE users SET active=? WHERE id=?',Number(parsed.data.active),target.id);
      if (parsed.data.password !== undefined) store.run('UPDATE users SET password_hash=? WHERE id=?',hashPassword(parsed.data.password),target.id);
      if (parsed.data.active === false || parsed.data.password !== undefined) store.run('DELETE FROM sessions WHERE user_id=?',target.id);
      store.audit(res.locals.user.id,'staff.update',{userId:target.id,fields:Object.keys(parsed.data).filter(key => key !== 'currentPassword')});
    });
    if (missing) { res.status(404).json({error:'الحساب غير موجود.'}); return; }
    if (lastAdmin) { res.status(409).json({error:'لازم يفضل حساب مبيعات أو مدير شغّال.'}); return; }
    if (parsed.data.active === false || parsed.data.password !== undefined) disconnectUser(String(target.id));
    res.json({ ok:true });
  });
  return router;
}
