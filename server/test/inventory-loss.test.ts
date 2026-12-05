import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { backfillInventoryLoss } from '../src/inventoryLoss.js';

/**
 * «تكلفة الفاقد» — the cost of stock that left the shelf without being sold.
 *
 * A sale is the only way stock used to leave with a price attached. Everything else — a write-off, a
 * stocktake that finds less than the book says, a crate moved to the damaged shelf — took the goods
 * and left the money unrecorded, so the shop's profit described only the goods that sold. These
 * tests pin the cost to each of those paths, and pin the two rules the rest of the system lives by:
 * a recorded cost is never recomputed later, and an unpriced loss is reported as unknown rather
 * than as zero.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'loss@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'loss@test.local', password: 'AdminPassword123!' })).body.token}` };
const { store } = instance;

const stamp = Date.now();
const warehouse = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن فاقد ${stamp}` })).body.warehouse.id;
const priced = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف مسعّر ${stamp}`, category: 'fertilizer', unit: 'شيكارة' })).body.product.id;
const unpriced = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف بلا سعر ${stamp}`, category: 'other', unit: 'زجاجة' })).body.product.id;
const customer = (await client.post('/api/customers').set(office).send({ name: `عميل فاقد ${stamp}`, phone: '01000000005', governorate: 'الاسكندرية', district: 'المنتزه', village: 'x' })).body.customer.id;
await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: priced, toWarehouseId: warehouse, qty: 0 });
await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: unpriced, toWarehouseId: warehouse, qty: 50 });
// 100 sacks at 250 piasters a sack = 250 EGP; the column holds thousandths of a piaster per unit.
assert.equal((await client.post('/api/stock/purchases').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: priced, supplier: 'مورد', unitCost: 250, qty: 100 })).status, 201);
const COST_MILLI = 250 * 100 * 1000;
const today = () => new Date().toISOString().slice(0, 10);
const lossOf = (movementId: string) => store.get('SELECT * FROM inventory_loss_values_v1 WHERE movement_id=?', movementId) as Record<string, any> | undefined;

test('a manual write-off records what the goods cost', async () => {
  const movementId = randomUUID();
  // Ten sacks written off: 10 × 250 EGP = 2500 EGP.
  const response = await client.post('/api/warehouse/movements').set(office)
    .send({ id: movementId, kind: 'out', productId: priced, fromWarehouseId: warehouse, qty: 10, note: 'أكياس اتقطعت' });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const row = lossOf(movementId);
  assert.ok(row, 'the write-off has a cost row');
  assert.equal(Number(row.unit_cost_milli_piasters), COST_MILLI);
  assert.equal(Number(row.amount_piasters), 250000, '2500 pounds in piasters');
  assert.equal(String(row.source), 'manual');
});

test('a transfer and an opening balance are not losses', async () => {
  const other = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن نقل ${stamp}` })).body.warehouse.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: priced, toWarehouseId: other, qty: 5 });
  const transferId = randomUUID();
  assert.equal((await client.post('/api/warehouse/movements').set(office).send({ id: transferId, kind: 'transfer', productId: priced, fromWarehouseId: warehouse, toWarehouseId: other, qty: 3 })).status, 201);
  assert.equal(lossOf(transferId), undefined, 'a transfer moves goods between shelves; nothing was lost');
  assert.equal(Number(store.get('SELECT COUNT(*) AS n FROM inventory_loss_values_v1 WHERE warehouse_id=?', other)!.n), 0);
});

test('a stocktake shortfall is a loss at cost; a surplus is not', async () => {
  const shortId = randomUUID();
  const book = Number((await client.get(`/api/warehouse/stock?warehouseId=${warehouse}`).set(office)).body.stock.find((x: any) => x.id === priced).qty);
  const response = await client.post('/api/stock/counts').set(office)
    .send({ id: shortId, warehouseId: warehouse, productId: priced, countedQty: book - 4, reason: 'الجرد لقى أقل' });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const row = lossOf(shortId);
  assert.ok(row, 'the shortfall has a cost row');
  assert.equal(Number(row.milli_qty), 4000, 'four sacks');
  assert.equal(Number(row.amount_piasters), 4 * 250 * 100, '4 × 250 EGP');
  assert.equal(String(row.source), 'stocktake');

  const surplusId = randomUUID();
  const current = Number((await client.get(`/api/warehouse/stock?warehouseId=${warehouse}`).set(office)).body.stock.find((x: any) => x.id === priced).qty);
  assert.equal((await client.post('/api/stock/counts').set(office).send({ id: surplusId, warehouseId: warehouse, productId: priced, countedQty: current + 2, reason: 'زيادة' })).status, 201);
  assert.equal(lossOf(surplusId), undefined, 'finding more stock is not a loss');
});

test('a supplier return is recorded as a credit, and the profit report keeps it out of the loss line', async () => {
  const returnId = randomUUID();
  assert.equal((await client.post('/api/stock/supplier-returns').set(office)
    .send({ id: returnId, warehouseId: warehouse, productId: priced, qty: 2, supplier: 'مورد', reason: 'بضاعة مرفوضة' })).status, 201);
  const row = lossOf(returnId);
  assert.ok(row, 'the goods left the shelf and their cost is accounted for');
  assert.equal(String(row.source), 'supplier_return');
  // It is a credit, so it must not be counted as a loss in the report — the shop is whole.
  const report = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.equal(report.lossesBySource.find((row: any) => row.source === 'supplier_return'), undefined,
    'the credit is not on the loss screen');
});

test('a loss on an item nobody priced is counted as unknown, not as zero', async () => {
  const movementId = randomUUID();
  assert.equal((await client.post('/api/warehouse/movements').set(office)
    .send({ id: movementId, kind: 'out', productId: unpriced, fromWarehouseId: warehouse, qty: 5, note: 'زجاجات اتكسرت' })).status, 201);
  assert.equal(lossOf(movementId), undefined, 'no row: a zero row would mean «these cost nothing»');
  const report = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.ok(report.unpricedLossMovements >= 1, 'and the report says the loss figure is low');
});

test('the loss is subtracted from net profit but not from gross profit', async () => {
  // A sale first, so there is a gross profit to compare against.
  assert.equal((await client.post('/api/sales').set(office)
    .send({ id: randomUUID(), customerId: customer, warehouseId: warehouse, lines: [{ productId: priced, qty: 10, price: 400 }], paid: 0 })).status, 201);
  const before = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  const movementId = randomUUID();
  assert.equal((await client.post('/api/warehouse/movements').set(office)
    .send({ id: movementId, kind: 'out', productId: priced, fromWarehouseId: warehouse, qty: 6, note: 'تلف في النقل' })).status, 201);

  const after = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.equal(after.losses, before.losses + 6 * 250, '6 sacks × 250 EGP');
  assert.equal(after.grossProfit, before.grossProfit, 'gross profit is about the goods that sold');
  assert.equal(after.netProfit, before.netProfit - 6 * 250, 'the money that vanished is subtracted from the result');
  // The `manual` row is the whole day's write-offs, not this one: 10 sacks from the first test,
  // 1 from the replay test and these 6.
  const manual = after.lossesBySource.find((row: any) => row.source === 'manual');
  assert.ok(manual && manual.total >= 6 * 250, `the write-offs are grouped under their source, got ${JSON.stringify(manual)}`);
});

test('a retried write-off does not record the loss twice', async () => {
  const movementId = randomUUID();
  const body = { id: movementId, kind: 'out', productId: priced, fromWarehouseId: warehouse, qty: 1, note: 'كيس واحد' };
  assert.equal((await client.post('/api/warehouse/movements').set(office).send(body)).status, 201);
  const again = await client.post('/api/warehouse/movements').set(office).send(body);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(Number(store.get('SELECT COUNT(*) AS n FROM inventory_loss_values_v1 WHERE movement_id=?', movementId)!.n), 1, 'one loss, not two');
});

test('damaged goods returned from a customer are a loss at the cost they were sold at', async () => {
  const saleId = randomUUID();
  assert.equal((await client.post('/api/sales').set(office)
    .send({ id: saleId, customerId: customer, warehouseId: warehouse, lines: [{ productId: priced, qty: 10, price: 400 }], paid: 0 })).status, 201);
  // The average was raised by nothing since, so the sale's cost is the same 250 EGP a sack.
  const detail = (await client.get(`/api/sales/corrections/sale/${saleId}`).set(office)).body;
  const before = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.equal((await client.post(`/api/sales/corrections/sale/${saleId}`).set(office).send({
    id: randomUUID(), reason: 'رجّع ٣ أكياس تالفة',
    balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 3000, returnedMilli: 3000, damagedMilli: 3000, stockKind: 'returned' }],
    cash: null,
  })).status, 201);

  // The correction removes the revenue and the cost of the three sacks from the sale — so the loss is
  // what the shop paid for goods it can no longer sell, and it is the only trace of them left.
  const after = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.equal(after.losses, before.losses + 3 * 250, '3 sacks at the cost they were sold at');
  assert.ok(after.lossesBySource.some((row: any) => row.source === 'damaged' && row.count >= 1));
  const damaged = store.get("SELECT SUM(amount_piasters) AS total FROM inventory_loss_values_v1 WHERE source='damaged'")!;
  assert.ok(Number(damaged.total) >= 3 * 250 * 100, 'the damaged row carries the money');
});

test('the backfill prices the movements that were on file before the table existed', async () => {
  /*
   * A shop running the previous release has a year of write-offs and counts with no cost recorded.
   * The backfill reads them back from the movements themselves; it must be idempotent, because it
   * runs at startup every time.
   */
  const item = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف ترحيل ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  const place = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن ترحيل ${stamp}` })).body.warehouse.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: item, toWarehouseId: place, qty: 0 });
  await client.post('/api/stock/purchases').set(office).send({ id: randomUUID(), warehouseId: place, productId: item, supplier: 'مورد', unitCost: 60, qty: 20 });
  // Two movements written straight into the table, the way the old release wrote them.
  const oldA = randomUUID(), oldB = randomUUID();
  for (const [id, qty] of [[oldA, 5000], [oldB, 3000]] as Array<[string, number]>) {
    store.run(`INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_id,actor_name,created_at)
      VALUES(?,?,?,?,NULL,?,?,'manual',NULL,'قديم',?)`, id, 'out', item, place, qty, 'صرف قديم', Date.now());
  }
  // Every unpriced movement in the file gets a row, not just the two written here — the test's own
  // earlier write-offs on other items are in the same database, and the backfill is not selective.
  const priced = backfillInventoryLoss(store);
  assert.ok(priced >= 2, `both old movements are priced, got ${priced}`);
  assert.equal(backfillInventoryLoss(store), 0, 'a second run writes nothing: it is idempotent');
  assert.equal(Number(lossOf(oldA)!.amount_piasters), Math.round(5 * 60 * 100));
  assert.equal(Number(lossOf(oldB)!.amount_piasters), Math.round(3 * 60 * 100));
});

test('the backfill prices an old movement at the cost of its own month, not at today\'s average', async () => {
  /*
   * Buying cheap in October and dear in December moves the average. A write-off from October priced
   * at December's average restates a month the owner has already read, so the backfill replays the
   * receipts instead of reading the current number.
   */
  const item = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف شهور ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  const place = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن شهور ${stamp}` })).body.warehouse.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: item, toWarehouseId: place, qty: 0 });
  const old = Date.now() - 60 * 24 * 3600_000;
  // October: 10 units at 40 EGP, backdated the way a restored database carries old rows.
  store.run(`INSERT INTO purchase_receipts_v1(id,warehouse_id,product_id,supplier,unit_cost_piasters,milli_qty,actor_name,created_at)
    VALUES(?,?,?,'مورد',4000,10000,'قديم',?)`, randomUUID(), place, item, old);
  // The receipt's other half, which the running-average code writes in the same transaction: the
  // stock is on the shelf and the average is the October price. Without it the next purchase would
  // see an empty shelf and simply become the cost, which is a different arithmetic than the one
  // under test.
  store.run('UPDATE warehouse_stock SET milli_qty=milli_qty+10000 WHERE warehouse_id=? AND product_id=?', place, item);
  store.run('UPDATE products SET avg_cost_milli_piasters=? WHERE id=?', 40 * 100 * 1000, item);
  // December: 10 more at 80 EGP, which raises the current average to 60.
  assert.equal((await client.post('/api/stock/purchases').set(office).send({ id: randomUUID(), warehouseId: place, productId: item, supplier: 'مورد', unitCost: 80, qty: 10 })).status, 201);
  assert.equal(Number(store.get('SELECT avg_cost_milli_piasters AS c FROM products WHERE id=?', item)!.c), 60 * 100 * 1000);

  const writeOff = randomUUID();
  store.run(`INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_name,created_at)
    VALUES(?,'out',?,?,NULL,5000,'كيس ضاع','manual','قديم',?)`, writeOff, item, place, old);
  backfillInventoryLoss(store);
  const row = lossOf(writeOff);
  assert.ok(row, 'the old write-off is priced');
  assert.equal(Number(row.unit_cost_milli_piasters), 40 * 100 * 1000, 'October cost, not the 60 in force today');
  assert.equal(Number(row.amount_piasters), 5 * 40 * 100, '5 × 40 EGP');
});

test('the backfill leaves a sale alone, and leaves a movement from before any purchase unpriced', async () => {
  const item = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف بيع ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  const place = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن بيع ${stamp}` })).body.warehouse.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: item, toWarehouseId: place, qty: 0 });
  const beforeAnyPurchase = randomUUID();
  store.run(`INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_name,created_at)
    VALUES(?,'out',?,?,NULL,1000,'ضاع قبل أول مشترى','manual','قديم',?)`, beforeAnyPurchase, item, place, Date.now() - 10 * 24 * 3600_000);
  assert.equal((await client.post('/api/stock/purchases').set(office).send({ id: randomUUID(), warehouseId: place, productId: item, supplier: 'مورد', unitCost: 30, qty: 10 })).status, 201);

  // A sale written the way the old release wrote it: the note is the only marker of why it happened.
  const saleMovement = randomUUID();
  store.run(`INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_name,created_at)
    VALUES(?,'out',?,?,NULL,2000,'صرف للفاتورة رقم 77','sale','قديم',?)`, saleMovement, item, place, Date.now());
  backfillInventoryLoss(store);

  assert.equal(lossOf(saleMovement), undefined, 'a sale is already costed per line; costing it here would count it twice');
  assert.equal(lossOf(beforeAnyPurchase), undefined, 'nothing had been bought yet, so the loss is unknown, not free');
});
test('the unpriced counter names write-offs, not sales and not goods bought after the loss', async () => {
  /*
   * The counter's job is to say «the loss figure below is lower than the truth». A sale is not low —
   * it is costed on its line. An item that was never priced at the time of the write-off is a real
   * gap even if someone has since bought it, and its average now exists.
   */
  const item = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف عدّاد ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  const place = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن عدّاد ${stamp}` })).body.warehouse.id;
  // Opening stock at qty 0 has no cost, so the shelf gets a unit from the opening balance itself —
  // an opening balance carries no price either, which is exactly the case under test.
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: item, toWarehouseId: place, qty: 1 });
  // A sale of goods nobody had priced: it must not raise the warning.
  assert.equal((await client.post('/api/sales').set(office)
    .send({ id: randomUUID(), customerId: customer, warehouseId: place, lines: [{ productId: item, qty: 1, price: 100 }], paid: 0 })).status, 201);
  // Stock bought only afterwards, so the item has a price today but had none when the goods went.
  const wentEarly = randomUUID();
  store.run(`INSERT INTO inventory_movements(id,kind,product_id,from_warehouse_id,to_warehouse_id,milli_qty,note,source,actor_name,created_at)
    VALUES(?,'out',?,?,NULL,1000,'ضاع','manual','قديم',?)`, wentEarly, item, place, Date.now() - 24 * 3600_000);
  assert.equal((await client.post('/api/stock/purchases').set(office).send({ id: randomUUID(), warehouseId: place, productId: item, supplier: 'مورد', unitCost: 100, qty: 20 })).status, 201);
  assert.ok(store.get('SELECT avg_cost_milli_piasters AS c FROM products WHERE id=?', item)!.c, 'the item has a price now');

  const report = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  const unpriced = store.all(`SELECT m.id FROM inventory_movements m WHERE m.product_id=? AND m.kind='out' AND m.source<>'sale'
    AND NOT EXISTS(SELECT 1 FROM inventory_loss_values_v1 l WHERE l.movement_id=m.id)`, item);
  assert.deepEqual(unpriced.map((row: any) => String(row.id)), [wentEarly], 'only the write-off is unpriced; the sale is costed on its line');
  assert.ok(report.unpricedLossMovements >= 1, 'and the report counts it');
});