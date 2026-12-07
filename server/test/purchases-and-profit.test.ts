import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * «المشتريات والتكلفة والربح» — the leg the system did not have.
 *
 * Before this, stock arrived through a movement with no price, so the office could read a month of
 * revenue and never what the goods in it cost. These tests pin the whole chain: a purchase moves the
 * shelf and sets a running average, an invoice copies that average at confirmation, and the profit
 * report separates what it can cost from what it cannot instead of calling the difference profit.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'owner@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'owner@test.local', password: 'AdminPassword123!' })).body.token}` };
await client.post('/api/reps').set(office).send({ name: 'مهندس الربح', email: 'profit-rep@test.local', password: 'RepPassword123!', region: 'الاسكندرية' });
const rep = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'profit-rep@test.local', password: 'RepPassword123!' })).body.token}` };

const warehouse = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن ربح ${Date.now()}` })).body.warehouse.id;
const product = (await client.post('/api/warehouse/products').set(office).send({ name: `سماد ربح ${Date.now()}`, category: 'fertilizer', unit: 'شيكارة' })).body.product.id;
const unpriced = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف بلا شراء ${Date.now()}`, category: 'other', unit: 'زجاجة' })).body.product.id;
const customer = (await client.post('/api/customers').set(office).send({ name: `عميل ربح ${Date.now()}`, phone: '01000000001', governorate: 'الاسكندرية', district: 'المنتزه', village: 'المنتزه' })).body.customer.id;
await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 100 });
await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: unpriced, toWarehouseId: warehouse, qty: 100 });

const stockOf = async (id = product) => (await client.get(`/api/warehouse/stock?warehouseId=${warehouse}`).set(office)).body.stock.find((x: any) => x.id === id)?.qty;
const averageOf = (id: string) => Number(instance.store.get('SELECT avg_cost_milli_piasters AS cost FROM products WHERE id=?', id)?.cost ?? NaN);
const buy = (body: Record<string, unknown>) => client.post('/api/stock/purchases').set(office).send({ warehouseId: warehouse, supplier: 'شركة السماد', ...body });

test('a purchase adds the goods to the shelf and records what they cost', async () => {
  const before = await stockOf();
  const response = await buy({ id: randomUUID(), productId: product, unitCost: 200, qty: 40, paid: 3000 });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(response.body.duplicate, false);
  assert.equal(await stockOf(), before + 40, 'the shelf moved by the quantity bought');
  // 200 EGP a sack, in thousandths of a piaster: 200 * 100 * 1000.
  assert.equal(averageOf(product), 200 * 100 * 1000, 'the average cost is the only purchase so far');
  const listed = (await client.get('/api/stock/purchases').set(office)).body.purchases.find((x: any) => x.id === response.body.requestId);
  assert.equal(listed.unitCost, 200);
  assert.equal(listed.qty, 40);
  assert.equal(listed.total, 8000, 'the document totals what was bought, not what was paid');
  assert.equal(listed.paid, 3000);
});

test('the average is weighted by quantity, not a plain mean of the last two prices', async () => {
  // 140 on the shelf averaging 200, plus 40 bought at 300 → (140*200 + 40*300)/180 = 222.22 EGP.
  const response = await buy({ id: randomUUID(), productId: product, unitCost: 300, qty: 40 });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(averageOf(product), Math.round((200 * 100 * 1000 * 140 + 300 * 100 * 1000 * 40) / 180));
});

test('replaying the same purchase stores nothing twice', async () => {
  const before = await stockOf();
  const body = { id: randomUUID(), productId: product, unitCost: 250, qty: 10 };
  assert.equal((await buy(body)).status, 201);
  const again = await buy(body);
  assert.equal(again.status, 200, 'a retry is acknowledged, not repeated');
  assert.equal(again.body.duplicate, true);
  assert.equal(await stockOf(), before + 10, 'only one receipt reached the shelf');
});

test('the same id with different numbers is a conflict, never an overwrite', async () => {
  const id = randomUUID();
  assert.equal((await buy({ id, productId: product, unitCost: 250, qty: 5 })).status, 201);
  const conflicting = await buy({ id, productId: product, unitCost: 250, qty: 6 });
  assert.equal(conflicting.status, 409);
  assert.equal(conflicting.body.code, 'REQUEST_CONFLICT');
});

test('paying more than the purchase costs is refused, so a supplier balance cannot go negative', async () => {
  const response = await buy({ id: randomUUID(), productId: product, unitCost: 100, qty: 2, paid: 500 });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'PAID_OVER_TOTAL');
});

test('a purchase into a warehouse that never held the item is refused', async () => {
  const response = await buy({ id: randomUUID(), productId: unpriced, unitCost: 10, qty: 1, warehouseId: (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن فاضي ${Date.now()}` })).body.warehouse.id });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'STOCK_NOT_INITIALIZED');
});

test('an invoice records the cost it was sold at, and a later purchase does not rewrite it', async () => {
  const saleId = randomUUID();
  const sale = await client.post('/api/sales').set(office).send({
    id: saleId, customerId: customer, warehouseId: warehouse,
    lines: [{ productId: product, qty: 10, price: 400 }], paid: 0,
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const costRow = instance.store.get('SELECT unit_cost_milli_piasters AS c FROM office_sale_line_costs_v1 WHERE sale_id=?', saleId);
  const costAtSale = Number(costRow.c);
  assert.ok(costAtSale > 0, 'the line carries a cost');
  // A much more expensive delivery arrives afterwards.
  assert.equal((await buy({ id: randomUUID(), productId: product, unitCost: 900, qty: 50 })).status, 201);
  const after = instance.store.get('SELECT unit_cost_milli_piasters AS c FROM office_sale_line_costs_v1 WHERE sale_id=?', saleId);
  assert.equal(Number(after.c), costAtSale, 'the old invoice still costs what it cost');
});

test('the profit report separates priced revenue from what nobody has priced', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const report = await client.get(`/api/sales/profit?from=${today}&to=${today}`).set(office);
  assert.equal(report.status, 200, JSON.stringify(report.body));
  assert.ok(report.body.revenue > 0, 'the period has revenue');
  assert.ok(report.body.pricedRevenue > 0, 'at least the priced invoice counts');
  assert.ok(report.body.cost > 0, 'and it has a cost');
  assert.equal(report.body.unpricedRevenue, 0, 'nothing unpriced was sold in this test');
  // One invoice: 10 sacks at 400 = 4000 revenue, cost 10 × the average at the time.
  assert.equal(report.body.revenue, 4000);
  const row = report.body.products.find((x: any) => x.productId === product);
  assert.ok(row.grossProfit > 0 && row.grossProfit < row.revenue, 'margin is a real figure, not 100%');
  assert.equal(row.unpricedRevenue, 0);
});

test('a sale of stock nobody has priced is reported as unpriced, not as pure profit', async () => {
  // `unpriced` has an opening balance but no purchase, so its cost is unknown — a real state, not a bug.
  const sale = await client.post('/api/sales').set(office).send({
    id: randomUUID(), customerId: customer, warehouseId: warehouse,
    lines: [{ productId: unpriced, qty: 5, price: 100 }], paid: 0,
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const today = new Date().toISOString().slice(0, 10);
  const report = (await client.get(`/api/sales/profit?from=${today}&to=${today}`).set(office)).body;
  const row = report.products.find((x: any) => x.productId === unpriced);
  assert.equal(row.cost, null, 'no cost is claimed');
  assert.equal(row.unpricedRevenue, 500, 'the 500 is named as unpriced');
  assert.equal(row.grossProfit, 0, 'and it is not counted as profit');
  assert.equal(report.unpricedRevenue, 500);
  assert.ok(report.pricedShare < 1, 'the period is not fully costed, and the report says so');
});

test('the supplier balance is purchases minus what was paid on them', async () => {
  const suppliers = (await client.get('/api/stock/suppliers').set(office)).body.suppliers;
  const row = suppliers.find((x: any) => x.supplier === 'شركة السماد');
  assert.ok(row, 'the supplier is listed');
  assert.ok(row.owed > 0, `the shop still owes the supplier, got ${JSON.stringify(row)}`);
  assert.equal(row.total - row.paid, row.owed);
});

test('a purchase that was already sold on cannot be cancelled', async () => {
  const id = randomUUID();
  assert.equal((await buy({ id, productId: unpriced, unitCost: 50, qty: 20 })).status, 201);
  // Sell more than the shelf held before this purchase, so the purchase's own bags are gone.
  const sale = await client.post('/api/sales').set(office).send({
    id: randomUUID(), customerId: customer, warehouseId: warehouse,
    lines: [{ productId: unpriced, qty: 110, price: 100 }], paid: 0,
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const cancelled = await client.post(`/api/stock/purchases/${id}/cancel`).set(office).send({ reason: 'فاتورة المورد غلط' });
  assert.equal(cancelled.status, 409);
  assert.equal(cancelled.body.code, 'STOCK_SOLD');
});

test('a purchase that is still on the shelf is cancelled, fenced, and replayed as a no-op', async () => {
  const id = randomUUID();
  assert.equal((await buy({ id, productId: unpriced, unitCost: 20, qty: 10 })).status, 201);
  const before = await stockOf(unpriced);
  const first = await client.post(`/api/stock/purchases/${id}/cancel`).set(office).send({ reason: 'المورد رجع البضاعة' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(await stockOf(unpriced), before - 10, 'the goods came back off the shelf');
  const again = await client.post(`/api/stock/purchases/${id}/cancel`).set(office).send({ reason: 'المورد رجع البضاعة' });
  assert.equal(again.body.duplicate, true);
  assert.equal(await stockOf(unpriced), before - 10, 'the replay moved nothing');
  // The fence: a delayed retry of the original purchase must not recreate it.
  const retry = await buy({ id, productId: unpriced, unitCost: 20, qty: 10 });
  assert.equal(retry.status, 409);
  assert.equal(retry.body.code, 'REQUEST_CANCELLED');
});

test('a field engineer cannot read or write purchases', async () => {
  assert.equal((await client.get('/api/stock/purchases').set(rep)).status, 403);
  assert.equal((await buy({ id: randomUUID(), productId: product, unitCost: 1, qty: 1 })).status, 201);
  const asRep = await client.post('/api/stock/purchases').set(rep).send({ id: randomUUID(), warehouseId: warehouse, productId: product, supplier: 'مورد', unitCost: 1, qty: 1 });
  assert.equal(asRep.status, 403);
});

test('a supplier can be paid later, and the balance follows both kinds of payment', async () => {
  const before = (await client.get('/api/stock/suppliers').set(office)).body.suppliers.find((x: any) => x.supplier === 'شركة السماد');
  const payment = await client.post('/api/stock/supplier-payments').set(office)
    .send({ id: randomUUID(), supplier: 'شركة السماد', amount: before.owed - 100, method: 'transfer' });
  assert.equal(payment.status, 201, JSON.stringify(payment.body));
  assert.equal(payment.body.owed, 100, 'the balance is the old one minus the payment');
  const after = (await client.get('/api/stock/suppliers').set(office)).body.suppliers.find((x: any) => x.supplier === 'شركة السماد');
  assert.equal(after.owed, 100, 'the list reports what is actually left');
  assert.ok(after.lastPaidAt > 0, 'and when the last payment was made');
  const history = (await client.get('/api/stock/supplier-payments').set(office)).body.payments;
  assert.equal(history[0].amount, before.owed - 100);
  assert.equal(history[0].method, 'transfer');
});

test('paying a supplier more than is owed is refused, so a balance cannot go negative', async () => {
  const before = (await client.get('/api/stock/suppliers').set(office)).body.suppliers.find((x: any) => x.supplier === 'شركة السماد');
  const response = await client.post('/api/stock/supplier-payments').set(office)
    .send({ id: randomUUID(), supplier: 'شركة السماد', amount: before.owed + 1 });
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'OVERPAID');
});

test('a supplier nobody ever bought from is not a supplier', async () => {
  const response = await client.post('/api/stock/supplier-payments').set(office)
    .send({ id: randomUUID(), supplier: 'مورد وهمي', amount: 10 });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'UNKNOWN_SUPPLIER');
});

test('replaying a supplier payment does not pay twice', async () => {
  const before = (await client.get('/api/stock/suppliers').set(office)).body.suppliers.find((x: any) => x.supplier === 'شركة السماد');
  /*
   * A partial payment, deliberately.
   *
   * This test used to pay the whole balance, so the answer after the replay was 0 either way — the
   * right number for the wrong reason, and it hid a real defect: the replay branch returned before
   * the balance was computed, so `owed` kept its initial 0 while the supplier still had money
   * outstanding. Paying half means the remainder and zero are different numbers, and the assertion
   * can tell them apart.
   */
  const half = Math.round(before.owed * 50) / 100;
  const body = { id: randomUUID(), supplier: 'شركة السماد', amount: half };
  assert.equal((await client.post('/api/stock/supplier-payments').set(office).send(body)).status, 201, 'the first call pays');
  const again = await client.post('/api/stock/supplier-payments').set(office).send(body);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.owed, before.owed - half, 'a retry reports the balance it left, not zero');
  assert.ok(again.body.owed > 0, 'and the supplier is still owed the rest');
  const listed = (await client.get('/api/stock/suppliers').set(office)).body.suppliers.find((x: any) => x.supplier === 'شركة السماد');
  assert.equal(listed.owed, before.owed - half, 'the list agrees with the retried answer');
});

test('an expense is recorded on the day the money went out, not the day it was typed', async () => {
  const response = await client.post('/api/stock/expenses').set(office)
    .send({ id: randomUUID(), category: 'rent', amount: 1500, spentOn: '2026-10-01', note: 'إيجار أكتوبر', method: 'transfer' });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  const listed = await client.get('/api/stock/expenses?from=2026-10-01&to=2026-10-31').set(office);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.total, 1500);
  assert.equal(listed.body.expenses[0].spentOn, '2026-10-01');
  assert.equal(listed.body.categories[0].category, 'rent');
});

test('an expense outside the window is not counted in it', async () => {
  await client.post('/api/stock/expenses').set(office)
    .send({ id: randomUUID(), category: 'utilities', amount: 300, spentOn: '2026-09-15' });
  const october = await client.get('/api/stock/expenses?from=2026-10-01&to=2026-10-31').set(office);
  assert.equal(october.body.total, 1500, 'the September bill stays in September');
  const both = await client.get('/api/stock/expenses?from=2026-09-01&to=2026-10-31').set(office);
  assert.equal(both.body.total, 1800);
});

test('profit reports net after expenses, and says the two are different numbers', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const before = (await client.get(`/api/sales/profit?from=${today}&to=${today}`).set(office)).body;
  await client.post('/api/stock/expenses').set(office)
    .send({ id: randomUUID(), category: 'transport', amount: 200, spentOn: today });
  const after = (await client.get(`/api/sales/profit?from=${today}&to=${today}`).set(office)).body;
  assert.equal(after.expenses, before.expenses + 200, 'the expense lands in the period it was spent in');
  assert.equal(after.expensesByCategory.find((x: any) => x.category === 'transport').total, 200);
  // Gross profit is untouched by an expense; net profit moves by exactly the amount.
  assert.equal(after.grossProfit, before.grossProfit);
  assert.equal(after.netProfit, before.netProfit - 200);
});

test('an expense far in the future is refused rather than filed in a period nobody reads', async () => {
  const response = await client.post('/api/stock/expenses').set(office)
    .send({ id: randomUUID(), category: 'other', amount: 50, spentOn: '2036-01-01' });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, 'DATE_FUTURE');
});

test('replaying an expense records it once', async () => {
  const body = { id: randomUUID(), category: 'wages', amount: 900, spentOn: '2026-10-05' };
  assert.equal((await client.post('/api/stock/expenses').set(office).send(body)).status, 201);
  const again = await client.post('/api/stock/expenses').set(office).send(body);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  const listed = await client.get('/api/stock/expenses?from=2026-10-05&to=2026-10-05').set(office);
  assert.equal(listed.body.total, 900, 'one row, not two');
});

test('an expense of zero, or a made-up category, is refused', async () => {
  assert.equal((await client.post('/api/stock/expenses').set(office).send({ id: randomUUID(), category: 'rent', amount: 0, spentOn: '2026-10-01' })).status, 400);
  assert.equal((await client.post('/api/stock/expenses').set(office).send({ id: randomUUID(), category: 'bribes', amount: 10, spentOn: '2026-10-01' })).status, 400);
});

test('goods returned to a supplier reduce what is owed, instead of leaving the whole delivery on the bill', async () => {
  /*
   * The gap this closes was real and open for a few hours: a supplier return takes the crate off the
   * shelf but, before this, left the supplier's balance counting the delivery in full — so a shop
   * that sent half a delivery back went on appearing to owe all of it.
   */
  const before = (await client.get('/api/stock/suppliers').set(office)).body.suppliers.find((x: any) => x.supplier === 'شركة السماد');
  const shelf = (await client.get(`/api/warehouse/stock?warehouseId=${warehouse}`).set(office)).body.stock.find((x: any) => x.id === product).qty;
  const returnedAtCost = averageOf(product);
  const returned = await client.post('/api/stock/supplier-returns').set(office)
    .send({ id: randomUUID(), warehouseId: warehouse, productId: product, qty: 2, supplier: 'شركة السماد', reason: 'أكياس مقطوعة' });
  assert.equal(returned.status, 201, JSON.stringify(returned.body));
  assert.equal(await stockOf(), shelf - 2, 'and the goods still leave the shelf exactly as before');

  const after = (await client.get('/api/stock/suppliers').set(office)).body.suppliers.find((x: any) => x.supplier === 'شركة السماد');
  // Two units at the average cost they were carried at, in piasters.
  const credit = Math.round(returnedAtCost * 2000 / 1_000_000) / 100;
  assert.equal(after.credited, credit, 'the credit is the cost of what went back');
  assert.equal(after.owed, before.owed - credit, 'and it reduces the balance by exactly that');
  assert.equal((await client.get('/api/stock/suppliers').set(office)).body.suppliers[0].unpricedReturns, 0);
});

test('cancelling a purchase takes its cost back out of the average, in the scale the column uses', async () => {
  /*
   * The quiet version of «the goods came back but the price stayed»: the shelf loses the delivery
   * and every later invoice is costed at a number that includes goods the office said never arrived.
   * Nothing looks broken — the margin is just wrong, forever, by an amount nobody can point at.
   *
   * The scale is the part that is easy to get wrong: the column holds *thousandths of a piaster per
   * unit*, so a recomputation that stops one division early is off by a thousand and still looks
   * like a plausible large number.
   */
  const stamp = Date.now();
  const item = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف إلغاء ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  const place = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن إلغاء ${stamp}` })).body.warehouse.id;
  // An opening balance of zero: the shelf exists, and every unit on it after this point has a known
  // cost. A non-zero opening would be weighted too — see the test after this one for that rule.
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: item, toWarehouseId: place, qty: 0 });

  // 100 at 100, then 100 at 300 → average 200.
  const first = randomUUID(), second = randomUUID();
  assert.equal((await client.post('/api/stock/purchases').set(office).send({ id: first, warehouseId: place, productId: item, supplier: 'مورد', unitCost: 100, qty: 100 })).status, 201);
  assert.equal((await client.post('/api/stock/purchases').set(office).send({ id: second, warehouseId: place, productId: item, supplier: 'مورد', unitCost: 300, qty: 100 })).status, 201);
  assert.equal(averageOf(item), 200 * 100 * 1000, 'two equal lots at 100 and 300 average 200');

  // Cancel the expensive one: what is left is a single delivery at 100, so that is the cost again.
  const cancelled = await client.post(`/api/stock/purchases/${second}/cancel`).set(office).send({ reason: 'الفاتورة اتلغت عند المورد' });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(averageOf(item), 100 * 100 * 1000, 'the average fell back to the delivery that is still real, in milli-piasters');

  // And an invoice sold now is costed at that, not at the cancelled price.
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل إلغاء ${stamp}`, phone: '01000000003', governorate: 'الاسكندرية', district: 'المنتزه', village: 'x' })).body.customer.id;
  const saleId = randomUUID();
  assert.equal((await client.post('/api/sales').set(office).send({ id: saleId, customerId: customer, warehouseId: place, lines: [{ productId: item, qty: 5, price: 200 }], paid: 0 })).status, 201);
  assert.equal(Number(instance.store.get('SELECT unit_cost_milli_piasters AS c FROM office_sale_line_costs_v1 WHERE sale_id=?', saleId)!.c),
    100 * 100 * 1000, 'the sale carries the surviving cost, not the cancelled one');
});

test('cancelling the only purchase leaves the item unpriced instead of at zero', async () => {
  // Zero would mean «these goods cost nothing» and would print a 100% margin on them. Null is the
  // truth: nobody can say what they cost any more, and the profit report already knows how to say so.
  const stamp = Date.now();
  const item = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف وحيد ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  const place = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن وحيد ${stamp}` })).body.warehouse.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: item, toWarehouseId: place, qty: 50 });
  const id = randomUUID();
  assert.equal((await client.post('/api/stock/purchases').set(office).send({ id, warehouseId: place, productId: item, supplier: 'مورد', unitCost: 400, qty: 20 })).status, 201);
  assert.equal(averageOf(item), 400 * 100 * 1000);
  assert.equal((await client.post(`/api/stock/purchases/${id}/cancel`).set(office).send({ reason: 'غلط في التسجيل' })).status, 200);
  assert.equal(instance.store.get('SELECT avg_cost_milli_piasters AS c FROM products WHERE id=?', item)!.c, null,
    'no purchase left means unpriced, not free');
});

test('an opening balance with no known cost is carried at the first delivery price, and that is deliberate', async () => {
  /*
   * The shelf can hold stock that arrived before the office started recording purchases. Its cost is
   * unknown, and the arithmetic has to put *some* number on it or every margin that touches it is
   * unusable. The convention chosen: the first priced delivery sets the cost for what was already
   * there.
   *
   * It is a convention, not a measurement, so it is pinned here — a change to it would silently
   * restate the cost of every unit in every warehouse, and nothing else in the suite would notice.
   */
  const stamp = Date.now();
  const item = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف افتتاحي ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  const place = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن افتتاحي ${stamp}` })).body.warehouse.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: item, toWarehouseId: place, qty: 100 });
  assert.equal(instance.store.get('SELECT avg_cost_milli_piasters AS c FROM products WHERE id=?', item)!.c, null,
    'an opening balance alone is unpriced: nobody said what it cost');
  // 100 unknown-cost units, then 10 at 500. All 110 are now carried at 500.
  assert.equal((await client.post('/api/stock/purchases').set(office).send({ id: randomUUID(), warehouseId: place, productId: item, supplier: 'مورد', unitCost: 500, qty: 10 })).status, 201);
  assert.equal(averageOf(item), 500 * 100 * 1000,
    'the first priced delivery prices the opening balance too — a convention, not a measurement');
});

test('a return takes the cost of the returned goods out of the margin with it', async () => {
  /*
   * A correction is not just a smaller invoice: the goods came back, so the cost of those goods comes
   * back too. Reporting the revenue reduction and leaving the full cost would show a loss on a return
   * that actually made the shop whole — and it is exactly the kind of pair of numbers that drifts
   * apart when one side is derived from a view and the other from a stored column.
   */
  const stamp = Date.now();
  const item = (await client.post('/api/warehouse/products').set(office).send({ name: `صنف مرتجع ${stamp}`, category: 'other', unit: 'كيس' })).body.product.id;
  const place = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن مرتجع ${stamp}` })).body.warehouse.id;
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل مرتجع ${stamp}`, phone: '01000000004', governorate: 'الاسكندرية', district: 'المنتزه', village: 'x' })).body.customer.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: item, toWarehouseId: place, qty: 0 });
  assert.equal((await client.post('/api/stock/purchases').set(office).send({ id: randomUUID(), warehouseId: place, productId: item, supplier: 'مورد', unitCost: 100, qty: 100 })).status, 201);

  const saleId = randomUUID();
  // 10 sacks at 200, costing 100 each: revenue 2000, cost 1000, margin 1000.
  assert.equal((await client.post('/api/sales').set(office).send({ id: saleId, customerId: customer, warehouseId: place, lines: [{ productId: item, qty: 10, price: 200 }], paid: 0 })).status, 201);
  const today = new Date().toISOString().slice(0, 10);
  const before = (await client.get(`/api/sales/profit?from=${today}&to=${today}`).set(office)).body;
  const beforeRow = before.products.find((row: any) => row.productId === item);
  assert.deepEqual([beforeRow.revenue, beforeRow.cost, beforeRow.grossProfit], [2000, 1000, 1000]);

  // Four sacks come back, damaged: 4 × 200 of revenue goes, and 4 × 100 of cost goes with it.
  const detail = (await client.get(`/api/sales/corrections/sale/${saleId}`).set(office)).body;
  const corrected = await client.post(`/api/sales/corrections/sale/${saleId}`).set(office).send({
    id: randomUUID(), reason: 'رجّع ٤ أكياس تالفة',
    balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 4000, returnedMilli: 4000, damagedMilli: 4000, stockKind: 'returned' }],
    cash: null,
  });
  assert.equal(corrected.status, 201, JSON.stringify(corrected.body));

  const after = (await client.get(`/api/sales/profit?from=${today}&to=${today}`).set(office)).body;
  const afterRow = after.products.find((row: any) => row.productId === item);
  assert.deepEqual([afterRow.revenue, afterRow.cost, afterRow.grossProfit], [1200, 600, 600],
    'both sides fell by the same fraction, so the margin per sack is unchanged');
});
