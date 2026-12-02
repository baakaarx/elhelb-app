import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * «الجرد والتسويات ومرتجع المورد».
 *
 * What must never happen here: a stocktake that invents stock, a supplier return that takes more
 * than the shelf holds, or a repeated click that applies the same correction twice. Each test below
 * is one of those ways to get a warehouse balance wrong.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const login = async (email: string, password: string) => ({ Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email, password })).body.token}` });
const office = await login('office@test.local', 'AdminPassword123!');

const warehouse = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن جرد ${Date.now()}` })).body.warehouse.id;
const product = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف جرد ${Date.now()}`, category: 'other', unit: 'كيس' })).body.product.id;
const otherProduct = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف بلا رصيد ${Date.now()}`, category: 'other', unit: 'كيس' })).body.product.id;
await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 10 });
// A damaged warehouse is not something these routes create; the store installs one in a deployed
// database. This test creates its own and marks it, so the read-only guard is exercised here too.
const damagedWarehouse = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن تالف ${Date.now()}` })).body.warehouse.id;
instance.store.run('INSERT INTO damaged_warehouse_v1(singleton,warehouse_id) VALUES(1,?)', damagedWarehouse);

const stockOf = async (id = product, place = warehouse) =>
  (await client.get(`/api/warehouse/stock?warehouseId=${place}`).set(office)).body.stock.find((x: any) => x.id === id)?.qty;

test('a stocktake moves stock by the difference, and writes the book and the count', async () => {
  const counted = await client.post('/api/stock/counts').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, countedQty: 8.5, reason: 'تلف أثناء التخزين' });
  assert.equal(counted.status, 201, JSON.stringify(counted.body));
  assert.equal(counted.body.stocktake.bookQty, 10);
  assert.equal(counted.body.stocktake.countedQty, 8.5);
  assert.equal(counted.body.stocktake.diffQty, -1.5);
  assert.equal(await stockOf(), 8.5, 'the shelf now says 8.5');

  // Counting what is already on the book changes nothing and writes no movement.
  const same = await client.post('/api/stock/counts').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, countedQty: 8.5, reason: 'مراجعة دورية' });
  assert.equal(same.status, 201);
  assert.equal(same.body.stocktake.diffQty, 0);
  assert.equal(await stockOf(), 8.5);
  const movements = (await client.get(`/api/warehouse/movements?warehouseId=${warehouse}`).set(office)).body.movements;
  assert.equal(movements.filter((m: any) => m.kind === 'count').length, 1, 'only the real correction is in the history');

  // A count above the book is an increase, and it is recorded as such.
  const up = await client.post('/api/stock/counts').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, countedQty: 9, reason: 'وجدنا كيس زيادة' });
  assert.equal(up.body.stocktake.diffQty, 0.5);
  assert.equal(await stockOf(), 9);
});

test('a stocktake cannot invent stock where there is none, nor touch the damaged warehouse', async () => {
  const noStock = await client.post('/api/stock/counts').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: otherProduct, countedQty: 5, reason: 'جرد' });
  assert.equal(noStock.status, 409);
  assert.equal(noStock.body.code, 'STOCK_NOT_INITIALIZED');

  const damaged = await client.post('/api/stock/counts').set(office).send({ id: randomUUID(), warehouseId: damagedWarehouse, productId: product, countedQty: 1, reason: 'جرد' });
  assert.equal(damaged.status, 409);
  assert.equal(damaged.body.code, 'DAMAGED_READ_ONLY');

  const missing = await client.post('/api/stock/counts').set(office).send({ id: randomUUID(), warehouseId: randomUUID(), productId: product, countedQty: 1, reason: 'جرد' });
  assert.equal(missing.status, 400);
});

test('a stocktake needs a real reason and a sane quantity', async () => {
  const short = await client.post('/api/stock/counts').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, countedQty: 1, reason: 'لا' });
  assert.equal(short.status, 400);
  const excessive = await client.post('/api/stock/counts').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, countedQty: 1.0001, reason: 'جرد دوري' });
  assert.equal(excessive.status, 400, 'three decimals at most');
  const negative = await client.post('/api/stock/counts').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, countedQty: -1, reason: 'جرد دوري' });
  assert.equal(negative.status, 400);
});

test('the same stocktake id is a replay; a different payload is a conflict', async () => {
  const body = { id: randomUUID(), warehouseId: warehouse, productId: product, countedQty: 7, reason: 'نقص في النقل' };
  const first = await client.post('/api/stock/counts').set(office).send(body);
  assert.equal(first.status, 201);
  assert.equal(await stockOf(), 7);
  const replay = await client.post('/api/stock/counts').set(office).send(body);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  assert.equal(await stockOf(), 7, 'the replay did not move stock a second time');
  const conflict = await client.post('/api/stock/counts').set(office).send({ ...body, countedQty: 3 });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'REQUEST_CONFLICT');
  assert.equal(await stockOf(), 7);
});

test('a supplier return takes stock away, and never more than the shelf holds', async () => {
  const before = await stockOf();
  const returned = await client.post('/api/stock/supplier-returns').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, qty: 2, supplier: 'مورد الأسمدة', reason: 'بضاعة معيبة' });
  assert.equal(returned.status, 201, JSON.stringify(returned.body));
  assert.equal(returned.body.remainingQty, before - 2);
  assert.equal(await stockOf(), before - 2);

  const tooMuch = await client.post('/api/stock/supplier-returns').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, qty: 1000, supplier: 'مورد الأسمدة', reason: 'بضاعة معيبة' });
  assert.equal(tooMuch.status, 409);
  assert.equal(tooMuch.body.code, 'INSUFFICIENT_STOCK');
  assert.equal(await stockOf(), before - 2, 'nothing moved');

  const zero = await client.post('/api/stock/supplier-returns').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, qty: 0, supplier: 'مورد', reason: 'بضاعة معيبة' });
  assert.equal(zero.status, 400);

  const noSupplier = await client.post('/api/stock/supplier-returns').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, qty: 1, supplier: '  ', reason: 'بضاعة معيبة' });
  assert.equal(noSupplier.status, 400, 'a return without a supplier is not a paper trail');
});

test('a supplier return shows up in the warehouse history with its supplier', async () => {
  const movements = (await client.get(`/api/warehouse/movements?warehouseId=${warehouse}`).set(office)).body.movements;
  const returned = movements.filter((m: any) => m.kind === 'supplier_return');
  assert.equal(returned.length, 1);
  assert.equal(returned[0].qty, 2);
  assert.match(String(returned[0].note), /مورد الأسمدة/);
  assert.equal(String(returned[0].fromName).length > 0, true);
});

test('the settlement log lists counts and returns with both numbers', async () => {
  const log = (await client.get('/api/stock/settlements').set(office)).body;
  assert.equal(log.counts.length, 4, 'every count recorded above');
  assert.equal(log.returns.length, 1);
  const short = log.counts.find((c: any) => c.diffQty === -1.5);
  assert.equal(short.bookQty, 10);
  assert.equal(short.countQty, 8.5);
  assert.equal(short.reason, 'تلف أثناء التخزين');
  assert.equal(typeof short.warehouseName, 'string');
  // Filtering by warehouse must not mix in another one.
  const other = (await client.get(`/api/stock/settlements?warehouseId=${damagedWarehouse}`).set(office)).body;
  assert.equal(other.counts.length, 0);

  // An engineer is not an inventory clerk: the log, the count and the return are office-only.
  const rep = await client.post('/api/reps').set(office).send({ name: 'مهندس مخزن', email: 'stockrep@test.local', password: 'RepPassword123!', region: 'القاهرة' });
  assert.equal(rep.status, 201);
  const engineer = await login('stockrep@test.local', 'RepPassword123!');
  assert.equal((await client.get('/api/stock/settlements').set(engineer)).status, 403);
  assert.equal((await client.post('/api/stock/counts').set(engineer).send({ id: randomUUID(), warehouseId: warehouse, productId: product, countedQty: 1, reason: 'جرد' })).status, 403);
  assert.equal((await client.post('/api/stock/supplier-returns').set(engineer).send({ id: randomUUID(), warehouseId: warehouse, productId: product, qty: 1, supplier: 'مورد', reason: 'مرتجع' })).status, 403);
});

test('two supplier returns for the same last kilograms cannot both succeed', async () => {
  const place = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن سباق ${Date.now()}` })).body.warehouse.id;
  const item = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف سباق ${Date.now()}`, category: 'other', unit: 'كيس' })).body.product.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: item, toWarehouseId: place, qty: 3 });
  const body = (n: string) => ({ id: randomUUID(), warehouseId: place, productId: item, qty: 2, supplier: `مورد ${n}`, reason: 'بضاعة معيبة' });
  const [a, b] = await Promise.all([
    client.post('/api/stock/supplier-returns').set(office).send(body('أ')),
    client.post('/api/stock/supplier-returns').set(office).send(body('ب')),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409], 'only one takes the stock');
  const left = (await client.get(`/api/warehouse/stock?warehouseId=${place}`).set(office)).body.stock.find((x: any) => x.id === item).qty;
  assert.equal(left, 1, 'never negative');
});

test('a stocktake replay is a replay even for the same payload after a decision', async () => {
  const place = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن تكرار ${Date.now()}` })).body.warehouse.id;
  const item = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف تكرار ${Date.now()}`, category: 'other', unit: 'كيس' })).body.product.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: item, toWarehouseId: place, qty: 5 });
  const body = { id: randomUUID(), warehouseId: place, productId: item, countedQty: 4, reason: 'جرد أول' };
  assert.equal((await client.post('/api/stock/counts').set(office).send(body)).status, 201);
  const replay = await client.post('/api/stock/counts').set(office).send(body);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.stocktake.bookQty, 5, 'the original book quantity is reported back');
  assert.equal(replay.body.stocktake.diffQty, -1);
  const left = (await client.get(`/api/warehouse/stock?warehouseId=${place}`).set(office)).body.stock.find((x: any) => x.id === item).qty;
  assert.equal(left, 4, 'still four, not three');
});
