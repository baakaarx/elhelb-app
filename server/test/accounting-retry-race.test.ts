import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'race@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
const client = request(instance.app);
test.after(async () => instance.close());
const login = await client.post('/api/auth/login').send({ email: 'race@test.local', password: 'AdminPassword123!' });
const auth = { Authorization: `Bearer ${login.body.token}` };

/** Simulate the same request committing after the first lookup and before the lock. */
async function simulateRace(path: string, body: object) {
  const original = instance.store.transaction.bind(instance.store);
  instance.store.transaction = fn => { original(fn); original(fn); };
  try { return await client.post(path).set(auth).send(body); }
  finally { instance.store.transaction = original; }
}

test('opening, receipt and correction recover a request committed before the lock without applying it twice', async () => {
  const customer = (await client.post('/api/customers').set(auth).send({ name: 'عميل تزاحم الحساب' })).body.customer.id;
  const opening = { id: randomUUID(), customerId: customer, amount: 100 };
  const opened = await simulateRace('/api/sales/opening', opening);
  assert.equal(opened.status, 200, JSON.stringify(opened.body)); assert.equal(opened.body.duplicate, true);
  const receipt = { id: randomUUID(), customerId: customer, amount: 20 };
  const paid = await simulateRace('/api/sales/receipts', receipt);
  assert.equal(paid.status, 200, JSON.stringify(paid.body)); assert.equal(paid.body.duplicate, true);
  const path = `/api/sales/corrections/receipt/${receipt.id}`;
  const detail = (await client.get(path).set(auth)).body;
  const correction = { id: randomUUID(), reason: 'تصحيح تجربة التزاحم', balancePiasters: detail.balancePiasters, revision: detail.revision, lines: [], cash: { kind: 'refund', amountPiasters: 500 } };
  const corrected = await simulateRace(path, correction);
  assert.equal(corrected.status, 200, JSON.stringify(corrected.body)); assert.equal(corrected.body.duplicate, true);
  const statement = (await client.get(`/api/sales/statement/${customer}`).set(auth)).body;
  assert.equal(statement.due, 85);
  assert.equal(statement.receipts.length, 1);
  assert.equal(Number(instance.store.get('SELECT COUNT(*) AS n FROM office_corrections_v1 WHERE receipt_id=?', receipt.id)?.n), 1);
});

test('a rejected stock transfer leaves nothing half-applied and the same id succeeds once the cause is fixed', async () => {
  // A phone on a weak network retries the same movement id. A refusal must be a refusal on every
  // attempt — it must not deduct from one warehouse and then fail to add to the other.
  const from = (await client.post('/api/warehouse/warehouses').set(auth).send({ name: 'مخزن المرسل' })).body.warehouse.id;
  const to = (await client.post('/api/warehouse/warehouses').set(auth).send({ name: 'مخزن المستقبل' })).body.warehouse.id;
  const product = (await client.post('/api/warehouse/products').set(auth).send({ name: 'صنف النقل', category: 'other', unit: 'عبوة' })).body.product.id;
  await client.post('/api/warehouse/movements').set(auth).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: from, qty: 100 });
  const stockOf = async (warehouseId: string) =>
    (await client.get(`/api/warehouse/stock?warehouseId=${warehouseId}`).set(auth)).body.stock.find((row: any) => row.id === product)?.qty ?? null;

  const transfer = { id: randomUUID(), kind: 'transfer', productId: product, fromWarehouseId: from, toWarehouseId: to, qty: 2 };
  const first = await client.post('/api/warehouse/movements').set(auth).send(transfer);
  const retried = await client.post('/api/warehouse/movements').set(auth).send(transfer);
  assert.equal(first.status, 409);
  assert.equal(retried.status, 409);
  assert.equal(first.body.error, retried.body.error);
  assert.equal(await stockOf(from), 100, 'the source must not lose quantity to a refused transfer');
  assert.equal(await stockOf(to), null, 'the destination must not gain quantity either');

  // Once the destination has an opening balance, the same id is applied exactly once.
  await client.post('/api/warehouse/movements').set(auth).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: to, qty: 0 });
  const applied = await client.post('/api/warehouse/movements').set(auth).send(transfer);
  assert.ok([200, 201].includes(applied.status), JSON.stringify(applied.body));
  assert.equal(await stockOf(from), 98);
  assert.equal(await stockOf(to), 2);
});
