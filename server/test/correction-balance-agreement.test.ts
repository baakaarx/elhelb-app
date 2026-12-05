import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { customerBalancePiasters } from '../src/paymentCeiling.js';

/**
 * Two descriptions of one customer's debt, compared after every correction.
 *
 * `customerBalancePiasters` is what the payment ceiling and the office's receipt route act on:
 * `sales.total - paid` minus the corrections, summed from `office_correction_lines_v1`. The
 * `office_sales_net_v1` view is what the lists and the customer card show: the invoice line already
 * reduced by those same correction rows. They are written differently on purpose, and they have to
 * agree — a screen that prints one number while the ceiling acts on another refuses a receipt the
 * office can see is allowed, or accepts one it can see is not.
 *
 * The interesting case is not one correction but three. Each correction stores the money it removes
 * from the line; the views treat that column as the running total. If either side read an increment
 * as a total — or a total as an increment — the second correction would subtract the first one's
 * money again, and the customer's debt would shrink faster than his invoice.
 *
 * This test was written expecting that bug and found the arithmetic correct. It is kept because the
 * agreement is real and untested elsewhere, not because a defect was found in it.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'corr@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'corr@test.local', password: 'AdminPassword123!' })).body.token}` };
const stamp = Date.now();
const store = () => instance.store;

let seq = 0;
const newCustomer = async () => {
  const created = await client.post('/api/customers').set(office)
    .send({ name: `عميل تصحيح ${stamp}-${++seq}`, phone: `0100000${String(80000 + seq)}`, governorate: 'الاسكندرية', district: 'المنتزه', village: 'x' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.customer.id as string;
};
const newItem = async () => {
  const n = ++seq;
  const product = await client.post('/api/warehouse/products').set(office).send({ name: `صنف تصحيح ${stamp}-${n}`, category: 'other', unit: 'شيكارة' });
  assert.equal(product.status, 201, JSON.stringify(product.body));
  const warehouse = await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن تصحيح ${stamp}-${n}` });
  assert.equal(warehouse.status, 201, JSON.stringify(warehouse.body));
  const productId = product.body.product.id as string;
  const warehouseId = warehouse.body.warehouse.id as string;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId, toWarehouseId: warehouseId, qty: 100 });
  return { productId, warehouseId };
};
const sell = async (customerId: string, warehouseId: string, productId: string, paid = 0) => {
  const id = randomUUID();
  const response = await client.post('/api/sales').set(office)
    .send({ id, customerId, warehouseId, lines: [{ productId, qty: 10, price: 200 }], paid });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return id;
};
const ceilingOwed = (customerId: string) => customerBalancePiasters(store(), customerId);
const viewOwed = (customerId: string) => Math.round(Number(store().get(
  'SELECT COALESCE(SUM(total_piasters-paid_piasters),0) AS n FROM office_sales_net_v1 WHERE customer_id=?', customerId)!.n));
/** `quantity` is the delta this correction removes, fresh state read each time — as the screen does. */
const correct = async (saleId: string, quantity: number, reason: string) => {
  const detail = (await client.get(`/api/sales/corrections/sale/${saleId}`).set(office)).body;
  const response = await client.post(`/api/sales/corrections/sale/${saleId}`).set(office).send({
    id: randomUUID(), reason,
    balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: quantity, returnedMilli: quantity, damagedMilli: 0, stockKind: 'returned' }],
    cash: null,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
};

test('three corrections, and the ceiling and the screens agree after every one', async () => {
  const customerId = await newCustomer();
  const { productId, warehouseId } = await newItem();
  const saleId = await sell(customerId, warehouseId, productId);
  // 10 sacks at 200 EGP = 2,000 EGP, unpaid.
  assert.equal(ceilingOwed(customerId), 200_000);
  assert.equal(viewOwed(customerId), 200_000);

  await correct(saleId, 6000, 'رجع 6 شكاير');   // 4 left → 800 EGP
  assert.equal(ceilingOwed(customerId), 80_000, 'after the first: 800 EGP');
  assert.equal(viewOwed(customerId), 80_000, 'and the view says the same');

  await correct(saleId, 2000, 'رجع 2 كمان');    // 2 left → 400 EGP
  assert.equal(ceilingOwed(customerId), 40_000,
    'after the second: 400 EGP — 0 would mean the first correction was subtracted twice');
  assert.equal(viewOwed(customerId), 40_000);

  await correct(saleId, 2000, 'رجع الباقي');    // 0 left → 0 EGP
  assert.equal(ceilingOwed(customerId), 0, 'the invoice is fully returned: nothing is owed');
  assert.equal(viewOwed(customerId), 0);
});

test('cash handed back goes onto the debt, and the invoice report stays on the invoice', async () => {
  /*
   * Cash returned is money that left the drawer; the invoice already shrank by the sacks that came
   * back. Counting the refund against the debt as well would forgive the customer twice — 1,800 of
   * invoice plus 100 refunded would leave 1,700 owed on a 1,800 invoice.
   */
  const customerId = await newCustomer();
  const { productId, warehouseId } = await newItem();
  // 100 EGP was handed over at the counter, so there is cash to hand back; a refund on an unpaid
  // invoice is refused by the route, which is the correct answer and a different test.
  const saleId = await sell(customerId, warehouseId, productId, 100);
  const detail = (await client.get(`/api/sales/corrections/sale/${saleId}`).set(office)).body;
  const response = await client.post(`/api/sales/corrections/sale/${saleId}`).set(office).send({
    id: randomUUID(), reason: 'رجع كيس وخد فلوسه',
    balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 1000, returnedMilli: 1000, damagedMilli: 0, stockKind: 'returned' }],
    cash: { kind: 'refund', amountPiasters: 10_000 },
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(viewOwed(customerId), 170_000, '2,000 invoiced, less 100 paid, less the 200 sack');
  assert.equal(ceilingOwed(customerId), 180_000,
    'and the 100 handed back goes on top: money out of the till is owed again, not forgiven');
});
