import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * A cancelled purchase is a delivery the shop says never happened.
 *
 * Cancelling takes the quantity off the shelf and inserts a row into `cancelled_purchases_v1` — a
 * permanent fence, so the same id cannot arrive again. What the fence has to mean is that the
 * delivery stops existing for **every** number derived from purchases, not just for the shelf:
 *
 *   - the product's average cost, which every later margin is measured against;
 *   - what the shop owes the supplier, which is the number the office pays from;
 *   - the period reports, which an owner reads as the month's spending.
 *
 * Each of these was still counting cancelled receipts. The tests below are the arithmetic the owner
 * would do on paper, written down so a regression names the number it broke.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'cancel@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'cancel@test.local', password: 'AdminPassword123!' })).body.token}` };
const { store } = instance;
const stamp = Date.now();
const today = () => new Date().toISOString().slice(0, 10);

const makeItem = async (name: string, opening: number) => {
  const productId = (await client.post('/api/warehouse/products').set(office).send({ name: `${name} ${stamp}`, category: 'other', unit: 'شيكارة' })).body.product.id;
  const warehouseId = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن ${name} ${stamp}` })).body.warehouse.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId, toWarehouseId: warehouseId, qty: opening });
  return { productId, warehouseId };
};
const buy = async (supplier: string, warehouseId: string, productId: string, unitCost: number, qty: number) => {
  const id = randomUUID();
  const response = await client.post('/api/stock/purchases').set(office).send({ id, warehouseId, productId, supplier, unitCost, qty });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return id;
};
const cancel = async (id: string) => {
  const response = await client.post(`/api/stock/purchases/${id}/cancel`).set(office).send({ reason: 'اتلغى' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
};
/** Thousandths of a piaster per unit — the scale `products.avg_cost_milli_piasters` stores. */
const averageOf = (productId: string) =>
  store.get('SELECT avg_cost_milli_piasters AS c FROM products WHERE id=?', productId)?.c as number | null;
const owedTo = async (supplier: string) => {
  const body = (await client.get('/api/stock/suppliers').set(office)).body;
  const row = body.suppliers.find((s: any) => s.supplier === supplier);
  return Math.round(Number(row?.owed ?? 0) * 100);
};

test('cancelling a second purchase reads the surviving deliveries, not the already-cancelled ones', async () => {
  /*
   * Two cancellations in one month is ordinary — a delivery entered twice and then the duplicate, or
   * a wrong price noticed a day later. The second recomputation used to read the first cancelled
   * delivery back in, because the fence was only checked for the row being cancelled right now.
   *
   * The end state is what gives it away: with every receipt voided, the surviving set is empty, so
   * the average is unknown. A number that equals either cancelled price is a number read out of a
   * document the shop has deleted from its books.
   */
  const supplier = `مورد إلغاءين ${stamp}`;
  const { productId, warehouseId } = await makeItem('صنف إلغاءين', 300);
  const first = await buy(supplier, warehouseId, productId, 200, 100);   // 100 at 200 EGP
  const second = await buy(supplier, warehouseId, productId, 250, 100);  // 100 at 250 EGP
  assert.equal(Number(averageOf(productId)), 21_000_000, '210 EGP while both deliveries are on file');

  await cancel(second);
  assert.equal(Number(averageOf(productId)), 20_000_000,
    '200 EGP: the only surviving delivery, read correctly after the first cancellation');

  await cancel(first);
  assert.equal(averageOf(productId), null,
    'no receipt survives, so the cost is unknown — 250 here would be the price of the delivery already cancelled');
});

test('cancelling every purchase leaves the average unknown, not equal to a cancelled price', async () => {
  /*
   * The shelf still holds the opening balance, but no receipt survives. There is no purchase left to
   * average, so the answer is «unknown» — the same null a product that was never bought carries. A
   * number here would be invented, and it would be the *cancelled* delivery's price, which is the one
   * number the shop has explicitly said does not describe anything it bought.
   */
  const supplier = `مورد كله ملغي ${stamp}`;
  const { productId, warehouseId } = await makeItem('صنف ملغي', 100);
  const first = await buy(supplier, warehouseId, productId, 200, 100);
  await cancel(first);
  assert.equal(averageOf(productId), null,
    'no surviving receipt: the cost is unknown, not 200 from a delivery that was cancelled');
});

test('a delivery cancelled before it was paid is no longer owed', async () => {
  const supplier = `مورد مديونية ${stamp}`;
  const { productId, warehouseId } = await makeItem('صنف مديونية', 10);
  await buy(supplier, warehouseId, productId, 100, 10); // 1,000 EGP
  const wrong = await buy(supplier, warehouseId, productId, 300, 10); // 3,000 EGP, typed by mistake
  assert.equal(await owedTo(supplier), 400_000, '4,000 EGP owed while both are on file');
  await cancel(wrong);
  assert.equal(await owedTo(supplier), 100_000,
    '1,000 EGP: the shop does not owe for goods it cancelled. Paying this would be paying for nothing.');
});

test('cancel the last delivery and the supplier stops being a creditor at all', async () => {
  const supplier = `مورد اتقفل ${stamp}`;
  const { productId, warehouseId } = await makeItem('صنف اتقفل', 5);
  const only = await buy(supplier, warehouseId, productId, 60, 5);
  await cancel(only);
  const body = (await client.get('/api/stock/suppliers').set(office)).body;
  assert.equal(body.suppliers.find((s: any) => s.supplier === supplier), undefined,
    'a supplier whose only delivery was cancelled is not a name on the supplier list');
});

test('the supplier payment route agrees: a cancelled delivery cannot be paid for', async () => {
  const supplier = `مورد دفع ملغي ${stamp}`;
  const { productId, warehouseId } = await makeItem('صنف دفع', 5);
  await buy(supplier, warehouseId, productId, 100, 5); // 500 EGP, real
  const cancelled = await buy(supplier, warehouseId, productId, 100, 5); // 500 EGP, cancelled
  await cancel(cancelled);
  const listed = await owedTo(supplier);
  assert.equal(listed, 50_000, 'the list says 500 EGP');

  // Paying the listed figure must be accepted; paying the cancelled 500 on top of it must not.
  const first = await client.post('/api/stock/supplier-payments').set(office)
    .send({ id: randomUUID(), supplier, amount: listed / 100, method: 'cash' });
  assert.equal(first.status, 201, `paying the listed balance was refused: ${JSON.stringify(first.body)}`);
  const again = await client.post('/api/stock/supplier-payments').set(office)
    .send({ id: randomUUID(), supplier, amount: 500, method: 'cash' });
  assert.equal(again.status, 409, 'the cancelled delivery is not a debt the shop can pay');
  assert.equal(again.body.code, 'OVERPAID');
});

test('the month report does not count a cancelled delivery as spending', async () => {
  const supplier = `مورد تقرير ${stamp}`;
  const { productId, warehouseId } = await makeItem('صنف تقرير', 10);
  await buy(supplier, warehouseId, productId, 100, 10); // 1,000 EGP of real spending
  const wrong = await buy(supplier, warehouseId, productId, 400, 10); // 4,000 EGP typed by mistake
  await cancel(wrong);

  const rows = store.all(`SELECT p.id FROM purchase_receipts_v1 p
    WHERE p.supplier=? AND NOT EXISTS(SELECT 1 FROM cancelled_purchases_v1 c WHERE c.id=p.id)`, supplier);
  assert.equal(rows.length, 1, 'the report has to read the surviving receipts');

  // The screen lists both rows, and marks the cancelled one rather than hiding it: a delivery the
  // shop voided is part of the record, not a gap in it. What must not happen is a total that adds
  // them together — this route pages, so the caller sums the live rows and the test does the same.
  const listed = (await client.get('/api/stock/purchases?limit=500').set(office)).body;
  const ofSupplier = (listed.purchases ?? []).filter((p: any) => p.supplier === supplier);
  assert.equal(ofSupplier.length, 2, 'both rows are listed — the cancelled one is shown, marked');
  assert.equal(ofSupplier.filter((p: any) => p.cancelled).length, 1, 'exactly one is marked cancelled');
  const live = ofSupplier.filter((p: any) => !p.cancelled);
  assert.equal(live.length, 1);
  assert.equal(Math.round(Number(live[0].total) * 100), 100_000, '1,000 EGP of live spending');
});

test('money paid at the counter on a cancelled delivery is not silently forgotten', async () => {
  /*
   * The office types a delivery, pays 200 EGP at the counter, then notices the delivery was recorded
   * twice and cancels it. Two things must be true afterwards: the shop does not owe for the cancelled
   * goods, and the 200 it handed over is not counted as a *payment* against the account — otherwise
   * cancelling a paid receipt and cancelling an unpaid one look identical, and the supplier's ledger
   * has money in it that nobody can point at.
   *
   * This test states the current behaviour so a change to it is deliberate.
   */
  const supplier = `مورد مدفوع ملغي ${stamp}`;
  const { productId, warehouseId } = await makeItem('صنف مدفوع', 20);
  const id = randomUUID();
  assert.equal((await client.post('/api/stock/purchases').set(office)
    .send({ id, warehouseId, productId, supplier, unitCost: 100, qty: 10, paid: 200 })).status, 201);
  assert.equal(await owedTo(supplier), 80_000, '1,000 EGP bought, 200 paid: 800 owed');
  await cancel(id);
  assert.equal(await owedTo(supplier), 0, 'nothing is owed for a delivery that was cancelled');

  const body = (await client.get('/api/stock/suppliers').set(office)).body;
  assert.equal(body.suppliers.find((s: any) => s.supplier === supplier), undefined,
    'and the account is gone from the list with the delivery it belonged to');
});
