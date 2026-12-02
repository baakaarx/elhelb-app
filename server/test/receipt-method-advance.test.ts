import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * Two gaps in the payment screen: how the money arrived, and paying before you owe anything.
 *
 * The method is optional and has no default, because every receipt already on file and every
 * request sitting in an office tab was written without one — and that stored JSON is what makes a
 * retry idempotent. `advance` is the only way past «the payment cannot exceed what he owes»;
 * everything else still has to be money the customer actually owes.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'pay@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const auth = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'pay@test.local', password: 'AdminPassword123!' })).body.token}` };
const customer = async (name: string) => (await client.post('/api/customers').set(auth).send({ name })).body.customer.id;
const balanceOf = async (id: string) => (await client.get(`/api/sales/statement/${id}`).set(auth)).body;

test('the method is recorded, optional, and validated', async () => {
  const id = await customer('عميل طريقة الدفع');
  await client.post('/api/sales/opening').set(auth).send({ id: randomUUID(), customerId: id, amount: 1000 });

  const cash = await client.post('/api/sales/receipts').set(auth).send({ id: randomUUID(), customerId: id, amount: 100, method: 'cash' });
  assert.equal(cash.status, 201, JSON.stringify(cash.body));
  const statement = await balanceOf(id);
  assert.equal(statement.receipts[0].method, 'cash');
  assert.equal(statement.balance, 900);

  // No method at all is still accepted — a tab saved by an older build, and every receipt on file.
  assert.equal((await client.post('/api/sales/receipts').set(auth).send({ id: randomUUID(), customerId: id, amount: 50 })).status, 201);
  assert.equal((await balanceOf(id)).receipts[0].method, null);

  // A method the office never offered is not silently stored.
  const bogus = await client.post('/api/sales/receipts').set(auth).send({ id: randomUUID(), customerId: id, amount: 10, method: 'bitcoin' });
  assert.equal(bogus.status, 400);
  // Changing the method on a replay must not be treated as the same request.
  const original = { id: randomUUID(), customerId: id, amount: 25, method: 'cash' };
  assert.equal((await client.post('/api/sales/receipts').set(auth).send(original)).status, 201);
  const changed = await client.post('/api/sales/receipts').set(auth).send({ ...original, method: 'cheque' });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, 'REQUEST_CONFLICT');
});

test('an advance is allowed and reads as credit; anything else still cannot exceed the debt', async () => {
  const id = await customer('عميل عربون');

  // Nothing is owed, so an ordinary payment of 300 is refused.
  const refused = await client.post('/api/sales/receipts').set(auth).send({ id: randomUUID(), customerId: id, amount: 300 });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'PAYMENT');

  // The same money, declared as an advance for acoming delivery, is accepted.
  const advance = await client.post('/api/sales/receipts').set(auth).send({ id: randomUUID(), customerId: id, amount: 300, method: 'cash', advance: true });
  assert.equal(advance.status, 201, JSON.stringify(advance.body));
  const after = await balanceOf(id);
  assert.equal(after.balance, -300, 'a negative balance is a credit for the customer');
  assert.equal(after.due, 0, 'nothing is due');
  assert.equal(after.credit, 300, 'and it is shown as credit, not as a debt');
  assert.equal((await client.get('/api/sales/overview').set(auth)).body.credit, 300);

  // The credit is real money: a later invoice consumes it instead of adding debt.
  const warehouse = (await client.post('/api/warehouse/warehouses').set(auth).send({ name: 'مخزن العربون' })).body.warehouse.id;
  const product = (await client.post('/api/warehouse/products').set(auth).send({ name: 'صنف العربون', category: 'other', unit: 'عبوة' })).body.product.id;
  await client.post('/api/warehouse/movements').set(auth).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 10 });
  const sale = await client.post('/api/sales').set(auth).send({ id: randomUUID(), customerId: id, warehouseId: warehouse, paid: 0, lines: [{ productId: product, qty: 1, price: 100 }] });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  assert.equal((await balanceOf(id)).balance, -200, 'the 300 credit pays for the 100 invoice');
});

test('an advance replay is idempotent and a plain payment cannot masquerade as one', async () => {
  const id = await customer('عميل تكرار العربون');
  const advance = { id: randomUUID(), customerId: id, amount: 500, method: 'transfer', advance: true };
  assert.equal((await client.post('/api/sales/receipts').set(auth).send(advance)).status, 201);
  const replay = await client.post('/api/sales/receipts').set(auth).send(advance);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  assert.equal((await balanceOf(id)).balance, -500, 'the retry did not add a second credit');

  // Same id, now without the flag: different request, so it must conflict rather than overwrite.
  const withoutFlag = await client.post('/api/sales/receipts').set(auth).send({ ...advance, advance: false });
  assert.equal(withoutFlag.status, 409);
  assert.equal(withoutFlag.body.code, 'REQUEST_CONFLICT');
});
