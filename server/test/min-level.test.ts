import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * «less than 100» was the same shortage for 100 kg of fertiliser, 100 bottles of pesticide and
 * 100 tonnes of anything — the alert could not tell a real shortage from a quiet week. Each item
 * now carries its own reorder point, and an item that was never given one keeps the old default
 * so an untouched catalogue reads exactly as it did.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'minlevel@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const auth = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'minlevel@test.local', password: 'AdminPassword123!' })).body.token}` };
const warehouse = (await client.post('/api/warehouse/warehouses').set(auth).send({ name: 'مخزن الحدود' })).body.warehouse.id;

async function item(name: string, category: string, unit: string, qty: number) {
  const id = (await client.post('/api/warehouse/products').set(auth).send({ name, category, unit })).body.product.id;
  await client.post('/api/warehouse/movements').set(auth).send({ id: randomUUID(), kind: 'opening', productId: id, toWarehouseId: warehouse, qty });
  return id;
}
const low = async () => (await client.get('/api/warehouse/low-stock').set(auth)).body.items as Array<any>;

test('the reorder point belongs to the item, and an unset one keeps the old default', async () => {
  const sack = await item('يوريا شيكارة', 'fertilizer', 'شيكارة', 20);
  const bottle = await item('مبيد زجاجة', 'pesticide', 'زجاجة', 200);

  // The default still applies where nobody chose a number: 200 bottles is above 100.
  assert.deepEqual((await low()).map(row => row.productName), ['يوريا شيكارة']);

  // 100 bottles in stock is not a shortage for an item ordered 300 at a time.
  assert.equal((await client.patch(`/api/warehouse/products/${bottle}`).set(auth).send({ minQty: 300 })).status, 200);
  assert.equal((await client.patch(`/api/warehouse/products/${sack}`).set(auth).send({ minQty: 50 })).status, 200);
  const both = await low();
  assert.deepEqual(both.map(row => row.productName).sort(), ['مبيد زجاجة', 'يوريا شيكارة'].sort());
  const sackRow = both.find(row => row.productName === 'يوريا شيكارة');
  assert.equal(sackRow.minQty, 50);
  assert.equal(sackRow.qty, 20);

  // Editing anything else must not clear the limit.
  //
  // `product()` projects `min_milli_qty AS minMilli`, so the row handed to the edit handler has no
  // `min_milli_qty` key. Reading that name gave `undefined` every time, and `undefined` reached the
  // UPDATE — so renaming an item silently wiped the low-stock number its owner had chosen. Every
  // test that only ever sent `minQty` could not see it.
  assert.equal((await client.patch(`/api/warehouse/products/${sack}`).set(auth).send({ name: 'يوريا شيكارة ٥٠' })).status, 200);
  const afterRename = (await low()).find(row => row.productName === 'يوريا شيكارة ٥٠');
  assert.ok(afterRename, 'the item is still watched after a rename');
  assert.equal(afterRename.minQty, 50, 'and the limit its owner chose survived');

  // Clearing it returns the item to the shared default.
  await client.patch(`/api/warehouse/products/${bottle}`).set(auth).send({ minQty: null });
  assert.deepEqual((await low()).map(row => row.productName), ['يوريا شيكارة ٥٠']);
});
