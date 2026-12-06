import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * «التشغيلة» is the only thing that says which delivery a sack came from, and it decides what the
 * shelf really holds and which delivery a sale takes from. No other test touched these routes, so
 * the rules were held only by reading the code.
 *
 *  - a delivery raises the shelf and its own lot by the same amount, once, even on a retry;
 *  - a sale takes from the lot expiring soonest, and the lots still add up to the shelf;
 *  - a sale that would reach into an expired lot is refused rather than quietly shipped;
 *  - naming a lot for stock already on the shelf cannot claim more than the unbatched remainder.
 */

const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'lots@test.local', adminPassword: 'AdminPassword123!',
  loginAccountLimit: 500, loginRateLimit: { windowMs: 60000, limit: 5000 },
});
const client = request(instance.app);
test.after(async () => { await instance.close(); });

const login = await client.post('/api/auth/login').send({ email: 'lots@test.local', password: 'AdminPassword123!' });
const auth = { Authorization: `Bearer ${login.body.token}`, 'X-Mandoub-Client': 'admin' };

const post = async (path: string, body: object) => client.post(path).set(auth).send(body);
const shelfOf = async (warehouseId: string, productId: string) => {
  const res = await client.get(`/api/warehouse/stock?warehouseId=${warehouseId}`).set(auth);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return Number(res.body.stock.find((row: any) => row.id === productId)?.qty ?? 0);
};
const lotsOf = async (warehouseId: string, productId: string) => {
  const res = await client.get(`/api/stock/lots?warehouseId=${warehouseId}&productId=${productId}`).set(auth);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.lots as Array<{ batch: string; qty: number; expiresOn: string | null }>;
};
const leftOf = (lots: Array<{ batch: string; qty: number }>, batch: string) =>
  Number(lots.find(lot => lot.batch === batch)?.qty ?? 0);

let counter = 0;
async function makeStock(opening: number) {
  const stamp = ++counter;
  const warehouse = (await post('/api/warehouse/warehouses', { name: `مخزن التشغيلات ${stamp}` })).body.warehouse;
  const product = (await post('/api/warehouse/products', {
    name: `صنف التشغيلات ${stamp}`, category: 'fertilizer', unit: 'شيكارة', unitSize: '50',
  })).body.product;
  const opened = await post('/api/warehouse/movements', {
    id: randomUUID(), kind: 'opening', toWarehouseId: warehouse.id, productId: product.id, qty: opening,
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  return { warehouseId: warehouse.id as string, productId: product.id as string };
}

const rep = (await post('/api/reps', {
  name: 'مهندس التشغيلات', email: 'lotsrep@test.local', password: 'EngineerPass123',
  phone: '01000000000', region: 'الإسكندرية',
})).body.user;
const customer = (await post('/api/customers', { name: 'عميل التشغيلات', repId: rep.id })).body.customer;

const sell = (warehouseId: string, productId: string, qty: number) => post('/api/sales', {
  id: randomUUID(), customerId: customer.id, warehouseId, paid: 0,
  lines: [{ productId, qty, price: 100 }],
});

test('a delivery raises the shelf and its lot by the same amount, and a retry is not a second delivery', async () => {
  const { warehouseId, productId } = await makeStock(100);
  const id = randomUUID();

  const first = await post('/api/stock/lots', { id, warehouseId, productId, batch: 'B-1', expiresOn: '2027-06-30', qty: 30 });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(await shelfOf(warehouseId, productId), 130, 'the delivery must reach the shelf');
  assert.equal(leftOf(await lotsOf(warehouseId, productId), 'B-1'), 30);

  const again = await post('/api/stock/lots', { id, warehouseId, productId, batch: 'B-1', expiresOn: '2027-06-30', qty: 30 });
  assert.equal(again.status, 200, 'the same request id is the same delivery');
  assert.equal(again.body.duplicate, true);
  assert.equal(await shelfOf(warehouseId, productId), 130, 'a retry must not add the goods twice');
  assert.equal(leftOf(await lotsOf(warehouseId, productId), 'B-1'), 30);

  const different = await post('/api/stock/lots', { id, warehouseId, productId, batch: 'B-2', expiresOn: '2027-06-30', qty: 30 });
  assert.equal(different.status, 409, 'a reused request id with other contents is a conflict');
  assert.equal(different.body.code, 'REQUEST_CONFLICT');
});

test('a sale takes from the lot expiring soonest, and the lots still add up to the shelf', async () => {
  const { warehouseId, productId } = await makeStock(100);
  assert.equal((await post('/api/stock/lots/assign', { id: randomUUID(), warehouseId, productId, batch: 'قريب', expiresOn: '2027-01-01', qty: 40 })).status, 201);
  assert.equal((await post('/api/stock/lots/assign', { id: randomUUID(), warehouseId, productId, batch: 'بعيد', expiresOn: '2027-09-01', qty: 60 })).status, 201);

  assert.equal((await sell(warehouseId, productId, 20)).status, 201);
  let lots = await lotsOf(warehouseId, productId);
  assert.equal(leftOf(lots, 'قريب'), 20, 'the soonest lot goes first');
  assert.equal(leftOf(lots, 'بعيد'), 60, 'the later lot is untouched while the first covers the sale');

  assert.equal((await sell(warehouseId, productId, 30)).status, 201);
  lots = await lotsOf(warehouseId, productId);
  assert.equal(leftOf(lots, 'قريب'), 0, 'the first lot runs out exactly');
  assert.equal(leftOf(lots, 'بعيد'), 50, 'the remainder comes off the second lot');

  assert.equal((await sell(warehouseId, productId, 40)).status, 201);
  lots = await lotsOf(warehouseId, productId);
  assert.equal(leftOf(lots, 'بعيد'), 10);
  assert.equal(lots.reduce((sum, lot) => sum + lot.qty, 0), 10, 'the lots must still add up to the shelf');
  assert.equal(await shelfOf(warehouseId, productId), 10);
});

test('a sale that would reach into an expired lot is refused instead of shipped', async () => {
  const { warehouseId, productId } = await makeStock(100);
  assert.equal((await post('/api/stock/lots', { id: randomUUID(), warehouseId, productId, batch: 'منتهية', expiresOn: '2020-01-01', qty: 40 })).status, 201);
  assert.equal((await post('/api/stock/lots/assign', { id: randomUUID(), warehouseId, productId, batch: 'سارية', expiresOn: '2027-09-01', qty: 60 })).status, 201);

  // The shelf is 140: 100 opening plus the 40 that arrived as a batch. A refused sale must leave
  // every sack where it was.
  const sale = await sell(warehouseId, productId, 50);
  assert.equal(sale.status, 409, 'fifty would have to take forty expired sacks');
  assert.equal(sale.body.code, 'LOT_EXPIRED', JSON.stringify(sale.body));
  assert.equal(await shelfOf(warehouseId, productId), 140, 'a refused sale must not move stock');
  let lots = await lotsOf(warehouseId, productId);
  assert.equal(leftOf(lots, 'منتهية'), 40, 'nothing was taken from the expired batch either');
  assert.equal(leftOf(lots, 'سارية'), 60);

  // A line small enough to come entirely off the good batch is still refused while an expired batch
  // sits in front of it: the batches are consumed soonest-first, so the expired one is reached
  // before the good one is touched. This is the current rule, held here so that changing it is a
  // decision and not an accident — see docs/REVIEW-STATUS.md.
  const small = await sell(warehouseId, productId, 10);
  assert.equal(small.status, 409, 'an expired batch blocks the item until it is written off');
  assert.equal(small.body.code, 'LOT_EXPIRED');
  lots = await lotsOf(warehouseId, productId);
  assert.equal(leftOf(lots, 'سارية'), 60, 'the good batch is untouched');
});

test('naming a lot for stock already on the shelf cannot claim more than the unbatched remainder', async () => {
  const { warehouseId, productId } = await makeStock(100);

  assert.equal((await post('/api/stock/lots/assign', { id: randomUUID(), warehouseId, productId, batch: 'A', expiresOn: '2027-12-31', qty: 40 })).status, 201);
  assert.equal((await post('/api/stock/lots/assign', { id: randomUUID(), warehouseId, productId, batch: 'B', expiresOn: '2028-03-31', qty: 50 })).status, 201);

  const over = await post('/api/stock/lots/assign', { id: randomUUID(), warehouseId, productId, batch: 'C', expiresOn: '2028-06-30', qty: 20 });
  assert.equal(over.status, 409, 'ten sacks are left unbatched, not twenty');
  assert.equal(over.body.code, 'ASSIGNMENT_OVER_UNBATCHED');
  assert.equal(over.body.unbatched, 10, 'the answer names what is actually free');

  assert.equal(await shelfOf(warehouseId, productId), 100, 'an assignment never moves the shelf');

  const id = randomUUID();
  const first = await post('/api/stock/lots/assign', { id, warehouseId, productId, batch: 'A', qty: 10 });
  const again = await post('/api/stock/lots/assign', { id, warehouseId, productId, batch: 'A', qty: 10 });
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);

  const lots = await lotsOf(warehouseId, productId);
  assert.equal(lots.reduce((sum, lot) => sum + lot.qty, 0), 100, 'a retried assignment must not claim twice');
});
