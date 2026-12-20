import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';

import { createApp } from '../src/app.js';

/**
 * Item 5 of the pending list: the field engineer reads the live shelf before he writes an
 * order. The numbers are the office's own — same balances, same damaged-warehouse rule — and
 * the rest of the warehouse router stays closed to him exactly as it was.
 */
const instance = createApp({
  dbPath: ':memory:', production: false, retentionDays: 365, timezone: 'Africa/Cairo',
  adminEmail: 'admin@avail.test', adminPassword: 'TestPassword123!', allowedOrigins: [], port: 0,
  trustProxy: false, loginAccountLimit: 50, loginRateLimit: { windowMs: 60000, limit: 5000 },
  apiRateLimit: { windowMs: 60000, limit: 5000 },
});
const client = request(instance.app);
test.after(async () => { await instance.close(); });
const headers = (token: string, role: 'admin' | 'rep') => ({ 'X-Mandoub-Token': token, 'X-Mandoub-Client': role });

async function login(email: string, password: string) {
  const result = await client.post('/api/auth/login').send({ email, password });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.token as string;
}

let admin = headers('', 'admin');
let rep = headers('', 'rep');

test('set the installation up: a manager and an engineer', async () => {
  const adminToken = await login('admin@avail.test', 'TestPassword123!');
  admin = headers(adminToken, 'admin');
  const created = await client.post('/api/reps').set(admin)
    .send({ region: 'منطقة اختبار', name: 'مهندس المتاح', email: 'rep@avail.test', password: 'RepPassword123!' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  rep = headers(await login('rep@avail.test', 'RepPassword123!'), 'rep');
});

test('the shelf needs a signed-in account like every other route', async () => {
  assert.equal((await client.get('/api/warehouse/available')).status, 401, 'anonymous sees no numbers');
});

test('availability is the shelf summed live: zero, inactive and damaged stay out', async () => {
  const w1 = (await client.post('/api/warehouse/warehouses').set(admin).send({ name: 'المخزن الأساسي' })).body.warehouse.id as string;
  const w2 = (await client.post('/api/warehouse/warehouses').set(admin).send({ name: 'المخزن الثاني' })).body.warehouse.id as string;
  const product = async (name: string) => (await client.post('/api/warehouse/products').set(admin)
    .send({ name, category: 'fertilizer', unit: 'شيكارة' })).body.product.id as string;
  const p1 = await product('يوريا المتاحة');
  const p2 = await product('صنف بلا رصيد');
  const p3 = await product('سماد موقوف');
  const opening = (productId: string, toWarehouseId: string, qty: number) =>
    client.post('/api/warehouse/movements').set(admin)
      .send({ id: randomUUID(), kind: 'opening', productId, toWarehouseId, qty });

  assert.equal((await opening(p1, w1, 5)).status, 201);
  assert.equal((await opening(p1, w2, 3)).status, 201);
  // p2 never gets a balance; p3 gets one and is then taken off the list. Neither is available.
  assert.equal((await opening(p3, w1, 2)).status, 201);
  instance.store.run('UPDATE products SET active=0 WHERE id=?', p3);

  const first = await client.get('/api/warehouse/available').set(rep);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.items, [
    { id: p1, name: 'يوريا المتاحة', category: 'fertilizer', unit: 'شيكارة', unitSize: '', qty: 8 },
  ], 'both warehouses count; the zero-balance and inactive items do not');

  // The office's own rule: a damaged warehouse is not stock anyone counts on.
  instance.store.run('INSERT INTO damaged_warehouse_v1(singleton,warehouse_id) VALUES(1,?)', w2);
  const after = await client.get('/api/warehouse/available').set(rep);
  assert.equal(after.status, 200);
  assert.deepEqual(after.body.items.map((i: { qty: number }) => i.qty), [5], 'the damaged warehouse drops out');

  // The rest of the router is still office-only: reading availability opened one path, not the room.
  assert.equal((await client.get(`/api/warehouse/stock?warehouseId=${w1}`).set(rep)).status, 403);
  assert.equal((await client.get('/api/warehouse/low-stock').set(rep)).status, 403);
  assert.equal((await client.get('/api/warehouse/movements').set(rep)).status, 403);
  // The manager still sees the same numbers the field just read.
  const office = await client.get('/api/warehouse/available').set(admin);
  assert.equal(office.status, 200);
  assert.deepEqual(office.body.items.map((i: { qty: number }) => i.qty), [5]);
});
