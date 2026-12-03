import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * Two gaps between «what the shelf holds» and «which delivery it came from».
 *
 * **Naming the batch on a return.** Without it the shortfall is removed the way a sale removes it —
 * earliest expiry first — which is a guess. The storekeeper is holding the crate; a recall needs to
 * know exactly which delivery left.
 *
 * **Naming the batch of stock that was already there.** The opening balance is entered before anyone
 * records deliveries, so it has no batch, and a sale asking the batches to cover it is refused
 * LOT_SHORT even when the shelf plainly holds the goods. The office can now say which delivery that
 * stock came from.
 */
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
  apiRateLimit: { windowMs: 60_000, limit: 100_000 },
});
// `supertest` starts an ephemeral listener on `app` per request and closes it again, so the app must
// not be shut down until every test in this file has run.
test.after(async () => { await instance.close(); });
const client = request(instance.app);
const { store } = instance;
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'office@test.local', password: 'AdminPassword123!' })).body.token}` };

const warehouse = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن ${Date.now()}` })).body.warehouse.id;
const item = async (name: string) =>
  (await client.post('/api/warehouse/products').set(office).send({ name: `${name} ${Date.now()}${Math.random()}`, category: 'pesticide', unit: 'عبوة' })).body.product.id;
const day = (offset: number) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date(Date.now() + offset * 86_400_000));
const receive = (productId: string, qty: number, expiresOn: string, batch = `B-${randomUUID().slice(0, 8)}`) =>
  client.post('/api/stock/lots').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId, batch, expiresOn, qty });
const shelf = async (productId: string) =>
  Number((await client.get(`/api/warehouse/stock?warehouseId=${warehouse}`).set(office)).body.stock.find((row: any) => row.id === productId)?.qty ?? 0);
const onShelf = async (productId: string) =>
  (await client.get(`/api/stock/lots?productId=${productId}&warehouseId=${warehouse}&hasLeft=1`).set(office)).body.lots as Array<{ id: string; batch: string; qty: number; expiresOn: string | null }>;

test('a return can name the batch, and only that batch shrinks', async () => {
  const product = await item('صنف بترجيع مسمّى');
  assert.equal((await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 0 })).status, 201);

  // Two deliveries: the short-dated one is the one going back, even though the system would have
  // reached for it first anyway — the point is that it says so.
  const older = (await receive(product, 10, day(30))).body.lot.id;
  await receive(product, 20, day(300));
  assert.equal(await shelf(product), 30);

  const returned = await client.post('/api/stock/supplier-returns').set(office).send({
    id: randomUUID(), warehouseId: warehouse, productId: product, qty: 10, supplier: 'المورد', reason: 'منتهي', lotId: older,
  });
  assert.equal(returned.status, 201, JSON.stringify(returned.body));
  assert.equal(await shelf(product), 20);

  const lots = await onShelf(product);
  const named = lots.find(lot => lot.id === older);
  assert.equal(named, undefined, 'the named batch is what left, and it is gone');
  assert.equal(lots.length, 1);
  assert.equal(lots[0].qty, 20, 'the other delivery was untouched');
});

test('naming a batch that cannot cover the return is refused, and nothing moves', async () => {
  const product = await item('صنف ترجيع أكبر من التشغيلة');
  assert.equal((await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 0 })).status, 201);
  const small = (await receive(product, 3, day(60))).body.lot.id;
  await receive(product, 30, day(200));

  const before = await shelf(product);
  const refused = await client.post('/api/stock/supplier-returns').set(office).send({
    id: randomUUID(), warehouseId: warehouse, productId: product, qty: 10, supplier: 'المورد', reason: 'خطأ', lotId: small,
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'LOT_SHORT');
  assert.equal(await shelf(product), before, 'the shelf did not move');
  assert.ok((await onShelf(product)).some(lot => lot.id === small), 'and the named batch still holds its three');
});

test('the opening balance can be given a batch, so a later sale is not refused', async () => {
  const product = await item('صنف رصيد افتتاحي بلا تشغيلة');
  // 40 on the shelf from before anyone recorded deliveries.
  assert.equal((await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 40 })).status, 201);
  assert.equal((await onShelf(product)).length, 0, 'nothing claims it yet');

  // The unbatched remainder is the whole shelf, and no more.
  const tooMuch = await client.post('/api/stock/lots/assign').set(office).send({
    id: randomUUID(), warehouseId: warehouse, productId: product, batch: 'B-OPENING', expiresOn: day(365), qty: 41,
  });
  assert.equal(tooMuch.status, 409);
  assert.equal(tooMuch.body.code, 'ASSIGNMENT_OVER_UNBATCHED');
  assert.equal(tooMuch.body.unbatched, 40);

  const assigned = await client.post('/api/stock/lots/assign').set(office).send({
    id: randomUUID(), warehouseId: warehouse, productId: product, batch: 'B-OPENING', expiresOn: day(365), qty: 40,
  });
  assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
  assert.equal(assigned.body.lots[0].batch, 'B-OPENING');
  assert.equal(assigned.body.lots[0].qty, 40);

  // The shelf did not change — the goods were already there, only the paperwork caught up.
  assert.equal(await shelf(product), 40);
  // And the remainder is now zero, so a second assignment has nothing to claim.
  const again = await client.post('/api/stock/lots/assign').set(office).send({
    id: randomUUID(), warehouseId: warehouse, productId: product, batch: 'B-OTHER', expiresOn: day(365), qty: 1,
  });
  assert.equal(again.status, 409);
});

test('an assignment is idempotent, and a different payload under the same id is a conflict', async () => {
  // Re-open a client on the same app: `supertest` reuses the underlying server, and a run of a single
  // test by name still executes `test.after` from the tests before it.
  const product = await item('صنف إسناد مكرر');
  assert.equal((await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 10 })).status, 201);
  assert.equal((await receive(product, 5, day(90))).status, 201);

  // The lot is chosen once: after the assignment its own quantity has grown, and re-reading the list
  // would describe a different state than the request that is being retried.
  const lotId = (await onShelf(product))[0].id;
  const id = randomUUID();
  const first = await client.post('/api/stock/lots/assign').set(office).send({
    id, warehouseId: warehouse, productId: product, lotId, qty: 5,
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const replay = await client.post('/api/stock/lots/assign').set(office).send({
    id, warehouseId: warehouse, productId: product, lotId, qty: 5,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);

  // Same id, different quantity: a different decision, and it must not be silently merged.
  const conflict = await client.post('/api/stock/lots/assign').set(office).send({
    id, warehouseId: warehouse, productId: product, lotId, qty: 4,
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'REQUEST_CONFLICT');
  // Scoped to this decision: an earlier test in the file made its own assignment.
  assert.equal(Number(store.get('SELECT COUNT(*) AS c FROM stock_lot_assignments_v1 WHERE id=?', id)?.c), 1, 'one decision, one row');
});
