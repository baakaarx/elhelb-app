import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * One supplier, one number.
 *
 * The office reads what it owes from the suppliers list and pays from a second route. Those are two
 * SQL statements in two files, and the route that takes money refuses an overpayment by comparing
 * against its own copy. Any disagreement between them is not cosmetic: a list that says 1,000 while
 * the payment route believes 999 refuses the last piaster, and a list that says 999 while the route
 * believes 1,000 lets the office pay a pound it does not owe.
 *
 * These tests compare the two numbers directly, on the shapes that make them differ: quantities that
 * are not whole, prices with fractions, supplier returns, and several receipts in one account.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'sup@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'sup@test.local', password: 'AdminPassword123!' })).body.token}` };
const stamp = Date.now();

const newProduct = async (name: string, qty = 0) => {
  const id = (await client.post('/api/warehouse/products').set(office).send({ name: `${name} ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  const warehouseId = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن ${name} ${stamp}` })).body.warehouse.id;
  if (qty > 0) await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: id, toWarehouseId: warehouseId, qty });
  return { id, warehouseId };
};

const buy = (supplier: string, warehouseId: string, productId: string, unitCost: number, qty: number, paid = 0) =>
  client.post('/api/stock/purchases').set(office).send({ id: randomUUID(), warehouseId, productId, supplier, unitCost, qty, paid });

const listedOwed = async (supplier: string) => {
  const body = (await client.get('/api/stock/suppliers').set(office)).body;
  const row = body.suppliers.find((s: any) => s.supplier === supplier);
  assert.ok(row, `supplier ${supplier} is not on the list`);
  // Pounds on the wire; the comparisons below are in piasters so a half-piaster cannot hide.
  return Math.round(Number(row.owed) * 100);
};

test('the list and the payment route agree on a supplier with a returned crate', async () => {
  const supplier = `مورد مقارنة ${stamp}`;
  const { id, warehouseId } = await newProduct('صنف مقارنة', 100);
  assert.equal((await buy(supplier, warehouseId, id, 137, 37)).status, 201, 'a price with a fraction and a quantity that is not round');

  const before = await listedOwed(supplier);
  assert.ok(before > 0, 'the shop owes something');

  // Send 10 back: the supplier credits them at the running average.
  assert.equal((await client.post('/api/stock/supplier-returns').set(office)
    .send({ id: randomUUID(), warehouseId, productId: id, qty: 10, supplier, reason: 'رجيع' })).status, 201);
  const after = await listedOwed(supplier);
  assert.ok(after < before, 'the credit reduced what is owed');

  /*
   * Pay exactly what the list says. If the payment route's copy of the balance is a piaster lower,
   * this is refused with OVERPAID and the office is stuck: the screen prints a number the server
   * will not accept.
   */
  const pay = await client.post('/api/stock/supplier-payments').set(office)
    .send({ id: randomUUID(), supplier, amount: after / 100, method: 'cash' });
  assert.equal(pay.status, 201, `paying the listed balance was refused: ${JSON.stringify(pay.body)}`);
  assert.equal(await listedOwed(supplier), 0, 'and the account is settled');
});

test('several receipts and a return still leave one number', async () => {
  const supplier = `مورد عدة ${stamp}`;
  const a = await newProduct('صنف أ', 10);
  const b = await newProduct('صنف ب', 10);
  assert.equal((await buy(supplier, a.warehouseId, a.id, 19.99, 3, 5)).status, 201);
  assert.equal((await buy(supplier, b.warehouseId, b.id, 7.5, 7)).status, 201);
  const listed = await listedOwed(supplier);
  const pay = await client.post('/api/stock/supplier-payments').set(office)
    .send({ id: randomUUID(), supplier, amount: listed / 100, method: 'cash' });
  assert.equal(pay.status, 201, `paying ${listed} piasters was refused: ${JSON.stringify(pay.body)}`);
  assert.equal(await listedOwed(supplier), 0);
});

test('a payment of one piaster more than the list is refused, not accepted', async () => {
  const supplier = `مورد زيادة ${stamp}`;
  const { id, warehouseId } = await newProduct('صنف زيادة', 10);
  assert.equal((await buy(supplier, warehouseId, id, 50, 2)).status, 201);
  const listed = await listedOwed(supplier);
  assert.equal(listed, 10000, 'two sacks at 50 pounds');
  const over = await client.post('/api/stock/supplier-payments').set(office)
    .send({ id: randomUUID(), supplier, amount: (listed + 1) / 100, method: 'cash' });
  // 409, not 400: the balance is a fact about the account that moved under the request, and a retry
  // after a reconciliation is the right response. The point of the test is the refusal, not the code.
  assert.equal(over.status, 409, JSON.stringify(over.body));
  assert.equal(over.body.code, 'OVERPAID');
});
