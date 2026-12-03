import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * The batches may never claim more than the shelf holds.
 *
 * A sale takes from the batches itself, so it is already consistent. Everything else that lowers
 * `warehouse_stock` does not say which batch left — a supplier return, a manual write-off, a
 * stocktake — and the batches stayed where they were. The visible result is a lot that is «still
 * there» on paper after its goods went back to the supplier: every later sale of that product is
 * refused with LOT_EXPIRED, and a stocktake cannot repair it, because the shelf is already correct
 * and the count finds no difference.
 *
 * These tests walk that exact afternoon and check the three things the office would notice.
 */
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
  apiRateLimit: { windowMs: 60_000, limit: 100_000 },
});
test.after(async () => instance.close());
const client = request(instance.app);
const { store } = instance;
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'office@test.local', password: 'AdminPassword123!' })).body.token}` };

const warehouse = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن ${Date.now()}` })).body.warehouse.id;
const item = async (name: string) =>
  (await client.post('/api/warehouse/products').set(office).send({ name: `${name} ${Date.now()}${Math.random()}`, category: 'pesticide', unit: 'عبوة' })).body.product.id;
/** The shelf has to exist before anything can move on it, even at zero. */
const init = (productId: string) =>
  client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId, toWarehouseId: warehouse, qty: 0 });

const day = (offset: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date(Date.now() + offset * 86_400_000));

/** A delivery of `qty` with a stated expiry, which is what creates a batch. */
const receive = (productId: string, qty: number, expiresOn: string) =>
  client.post('/api/stock/lots').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId, batch: `B-${randomUUID().slice(0, 8)}`, expiresOn, qty });

const shelf = async (productId: string) =>
  Number((await client.get(`/api/warehouse/stock?warehouseId=${warehouse}`).set(office)).body.stock.find((row: any) => row.id === productId)?.qty ?? 0);
// `hasLeft=1` is how the shelf is viewed: an emptied batch is history, and the API keeps it in the
// unfiltered list on purpose so the office can see where a delivery went.
const lotsOf = async (productId: string) =>
  (await client.get(`/api/stock/lots?productId=${productId}&warehouseId=${warehouse}&hasLeft=1`).set(office)).body.lots as Array<{ id: string; qty: number; expiresOn: string | null }>;
/** Every batch ever recorded, emptied or not — what the history screen shows. */
const allLotsOf = async (productId: string) =>
  (await client.get(`/api/stock/lots?productId=${productId}&warehouseId=${warehouse}`).set(office)).body.lots as Array<{ id: string; qty: number; expiresOn: string | null }>;
const batchTotal = async (productId: string) => (await lotsOf(productId)).reduce((sum, lot) => sum + Number(lot.qty), 0);

test('a returned expired lot does not block the next sale', async () => {
  const product = await item('صنف مرتجع للمورد');
  assert.equal((await init(product)).status, 201);

  // Yesterday's delivery, expiring today: exactly what a storekeeper sends back.
  const delivered = await receive(product, 10, day(0));
  assert.equal(delivered.status, 201, JSON.stringify(delivered.body));
  assert.equal(await shelf(product), 10);
  assert.equal(await batchTotal(product), 10);

  const returned = await client.post('/api/stock/supplier-returns').set(office).send({
    id: randomUUID(), warehouseId: warehouse, productId: product, qty: 10, supplier: 'المورد', reason: 'منتهي',
  });
  assert.equal(returned.status, 201, JSON.stringify(returned.body));
  assert.equal(await shelf(product), 0);

  // Before the fix the expired lot still claimed its 10 against a shelf of zero: the product read as
  // «out of stock» and «has an expired batch» at the same time, and every sale hit the expired one.
  assert.equal(await batchTotal(product), 0, 'the batches followed the shelf down');

  // A count now finds nothing to correct, because the book was never wrong — only the batches were.
  const counted = await client.post('/api/stock/counts').set(office).send({
    id: randomUUID(), warehouseId: warehouse, productId: product, countedQty: 0, reason: 'جرد بعد المرتجع',
  });
  assert.equal(counted.status, 201, JSON.stringify(counted.body));
  assert.equal(Number(counted.body.stocktake.diffQty), 0, 'the shelf already matched the count');
  assert.equal(await batchTotal(product), 0, 'and the count did not resurrect the returned lot');

  // Deliver a fresh, valid batch: selling it must not trip over the returned one.
  const fresh = await receive(product, 5, day(180));
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  assert.equal(await shelf(product), 5);
  const onShelf = await lotsOf(product);
  assert.equal(onShelf.length, 1, 'only the fresh delivery is on the shelf');
  assert.equal(onShelf[0].qty, 5);
  assert.ok(onShelf[0].expiresOn !== null && onShelf[0].expiresOn > day(0), 'and it is the unexpired one');
  // The returned batch is history, not stock: still visible in the unfiltered list with nothing left.
  const history = await allLotsOf(product);
  assert.equal(history.length, 2, 'the returned delivery is still explained');
  assert.equal(history.filter(lot => Number(lot.qty) === 0).length, 1, 'with nothing left of it');
});

test('a manual write-off also drags the batches down', async () => {
  const product = await item('صنف شطب يدوي');
  assert.equal((await init(product)).status, 201);
  assert.equal((await receive(product, 15, day(120))).status, 201);
  assert.equal(await shelf(product), 15);

  const written = await client.post('/api/warehouse/movements').set(office).send({
    id: randomUUID(), kind: 'out', productId: product, fromWarehouseId: warehouse, qty: 15, note: 'تلف',
  });
  assert.equal(written.status, 201, JSON.stringify(written.body));
  assert.equal(await shelf(product), 0);
  assert.equal(await batchTotal(product), 0, 'no batch outlives the shelf');
});

test('two counts with the same reason are two counts, not one', async () => {
  const product = await item('صنف جرد مكرر');
  assert.equal((await init(product)).status, 201);
  assert.equal((await receive(product, 10, day(30))).status, 201);

  for (const countedQty of [5, 2]) {
    const counted = await client.post('/api/stock/counts').set(office).send({
      id: randomUUID(), warehouseId: warehouse, productId: product, countedQty, reason: 'نفس السبب',
    });
    assert.equal(counted.status, 201, JSON.stringify(counted.body));
  }
  // Each count keeps its own take key. Keyed by the free-text reason they would have shared a row,
  // and the second count would have added to the first one's take instead of its own.
  assert.equal(await shelf(product), 2);
  assert.equal(await batchTotal(product), 2, 'the shelf and the batches agree after two counts');
  const staleKeys = store.all("SELECT DISTINCT sale_id AS k FROM stock_lot_takes_v1 WHERE sale_id LIKE 'stocktake:%'");
  assert.equal(staleKeys.length, 0, 'no take is keyed by a reason any more');
});
