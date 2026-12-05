import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * The case for reading «تكلفة الفاقد» the way a careful accountant would, and where it breaks.
 *
 * These tests exist to answer two questions the earlier suite does not:
 *
 *   1. Is the expensive defect real? `recordInventoryLoss` writes a row and the caller returns
 *      success even when nothing was recorded, so a loss on an item with no purchase price is
 *      missing from `losses` — the money is simply not in the report. `unpricedLossMovements`
 *      counts that movement, which is honest, but it does not add the money back.
 *
 *   2. Do the two ways of recording a damaged return count the same sack twice? A customer's crate
 *      comes back broken; it is added to the damaged warehouse by an `in` movement *and* priced as
 *      a loss. If the damaged warehouse's own stock could later leave by `out`, the same crate
 *      would be a second loss. It cannot: that shelf refuses ordinary movements, and the refusal is
 *      what keeps the arithmetic honest.
 *
 * The first test states the gap in the unpriced case rather than hiding it; the second proves the
 * gap does not compound into a double count.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'review@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'review@test.local', password: 'AdminPassword123!' })).body.token}` };
const { store } = instance;
const stamp = Date.now();
const today = () => new Date().toISOString().slice(0, 10);

const warehouse = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن مراجعة ${stamp}` })).body.warehouse.id;
const product = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف مراجعة ${stamp}`, category: 'other', unit: 'شيكارة' })).body.product.id;
const customer = (await client.post('/api/customers').set(office).send({ name: `عميل مراجعة ${stamp}`, phone: '01000000009', governorate: 'الاسكندرية', district: 'المنتزه', village: 'x' })).body.customer.id;
await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 100 });
assert.equal((await client.post('/api/stock/purchases').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, supplier: 'مورد', unitCost: 100, qty: 100 })).status, 201);

test('an unpriced write-off is invisible in the money, and the report says so without fixing it', async () => {
  // A product that has never been bought: a crate of it is written off.
  const never = (await client.post('/api/warehouse/products').set(office).send({ name: `بلا سعر ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: never, toWarehouseId: warehouse, qty: 20 });
  const before = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;

  const writeOff = randomUUID();
  assert.equal((await client.post('/api/warehouse/movements').set(office)
    .send({ id: writeOff, kind: 'out', productId: never, fromWarehouseId: warehouse, qty: 20, note: 'اتلفت كلها' })).status, 201);

  const after = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.equal(store.get('SELECT 1 FROM inventory_loss_values_v1 WHERE movement_id=?', writeOff), undefined, 'no row, by design');
  assert.equal(after.losses, before.losses, 'and therefore no money in the loss line');
  assert.equal(after.unpricedLossMovements, before.unpricedLossMovements + 1, 'the report counts it as unknown');
  // The gap, stated: twenty sacks at an unknown price are gone, and the net profit is unchanged.
  assert.equal(after.netProfit, before.netProfit, 'the shop is twenty sacks poorer and the result does not move');
});

test('a damaged return priced at the loss line is not counted a second time when it leaves the damaged shelf', async () => {
  const saleId = randomUUID();
  assert.equal((await client.post('/api/sales').set(office)
    .send({ id: saleId, customerId: customer, warehouseId: warehouse, lines: [{ productId: product, qty: 10, price: 200 }], paid: 0 })).status, 201);
  const detail = (await client.get(`/api/sales/corrections/sale/${saleId}`).set(office)).body;
  const before = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.equal((await client.post(`/api/sales/corrections/sale/${saleId}`).set(office).send({
    id: randomUUID(), reason: 'رجّع ٢ تالف',
    balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 8000, returnedMilli: 2000, damagedMilli: 2000, stockKind: 'returned' }],
    cash: null,
  })).status, 201);
  const afterReturn = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.equal(afterReturn.losses, before.losses + 2 * 100, '2 sacks at their 100 EGP cost');

  /*
   * The damaged warehouse now holds those two sacks. It is a real warehouse with real stock, so a
   * write-off from it is possible — and that write-off is the same two sacks leaving again.
   */
  const damagedWarehouse = String(store.get('SELECT warehouse_id AS id FROM damaged_warehouse_v1 WHERE singleton=1')!.id);
  const held = store.get('SELECT milli_qty AS qty FROM warehouse_stock WHERE warehouse_id=? AND product_id=?', damagedWarehouse, product);
  assert.equal(Number(held?.qty), 2000, 'the two damaged sacks are on that shelf');
  const writeOff = randomUUID();
  const response = await client.post('/api/warehouse/movements').set(office)
    .send({ id: writeOff, kind: 'out', productId: product, fromWarehouseId: damagedWarehouse, qty: 2, note: 'اتشالت' });
  // Either the shelf refuses the movement (good) or the loss is counted twice (bad). Record which.
  /*
   * The shelf refuses it. That is the whole defence against the double count: the damaged warehouse
   * is display-and-returns only, so a crate that has already been priced as a loss cannot be taken
   * off it by hand and priced again. The test pins the refusal, because removing it would silently
   * count the same sacks twice and every other test would still pass.
   */
  assert.equal(response.status, 409, JSON.stringify(response.body));
  assert.equal(response.body.code, 'DAMAGED_READ_ONLY');
  const afterRefusal = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.equal(afterRefusal.losses, afterReturn.losses, 'nothing was counted twice');
});

test('an unpriced supplier return is a credit, not an unpriced loss', async () => {
  /*
   * «unpricedLossMovements» is a warning that the loss figure is low. A supplier return is not in
   * the loss figure at all — the supplier is crediting it — so counting a return there tells the
   * owner his losses are understated when what is actually unpriced is a credit note. The two
   * mistakes point in opposite directions and neither is the truth.
   */
  const never = (await client.post('/api/warehouse/products').set(office).send({ name: `بلا سعر مرتجع ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: never, toWarehouseId: warehouse, qty: 30 });
  const before = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.equal((await client.post('/api/stock/supplier-returns').set(office)
    .send({ id: randomUUID(), warehouseId: warehouse, productId: never, qty: 5, supplier: 'مورد', reason: 'بضاعة راجعة' })).status, 201);
  const after = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.equal(after.unpricedLossMovements, before.unpricedLossMovements,
    'a return nobody priced is a credit nobody priced; it is not a loss and must not raise the warning');
});

test('a damaged return whose sale line had no cost is counted as an unknown loss', async () => {
  /*
   * The damaged goods come back through an `in` movement marked as a sale correction, so a counter
   * that only looks at kinds that leave a shelf misses them. They left a customer's hands broken and
   * the shop cannot sell them: if nobody knows what they cost, the loss figure is low and must say so.
   */
  const never = (await client.post('/api/warehouse/products').set(office).send({ name: `بلا سعر تالف ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: never, toWarehouseId: warehouse, qty: 30 });
  const saleId = randomUUID();
  assert.equal((await client.post('/api/sales').set(office)
    .send({ id: saleId, customerId: customer, warehouseId: warehouse, lines: [{ productId: never, qty: 4, price: 50 }], paid: 0 })).status, 201);
  const before = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  const detail = (await client.get(`/api/sales/corrections/sale/${saleId}`).set(office)).body;
  assert.equal((await client.post(`/api/sales/corrections/sale/${saleId}`).set(office).send({
    id: randomUUID(), reason: 'رجّع تالف', balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 2000, returnedMilli: 2000, damagedMilli: 2000, stockKind: 'returned' }],
    cash: null,
  })).status, 201);
  const after = (await client.get(`/api/sales/profit?from=${today()}&to=${today()}`).set(office)).body;
  assert.equal(after.losses, before.losses, 'no money could be recorded for it');
  assert.equal(after.unpricedLossMovements, before.unpricedLossMovements + 1, 'so the report counts it among the unknown');
});
