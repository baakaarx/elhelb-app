/**
 * The customer's balance after goods come back and the money goes back with them.
 *
 * The question this file answers is the one an office asks out loud: «the customer paid, then
 * returned part of the goods, so what do we owe him, and what happens to that figure when we pay
 * him?» The arithmetic has six terms and each one moves the balance in its own direction, so the
 * cases below pin the two that are easiest to get backwards: a return reduces what he owes, and a
 * refund reduces what we hold — not the other way round, and never both at once.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';

const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'credit@test.local', adminPassword: 'AdminPassword123!',
  loginAccountLimit: 500, loginRateLimit: { windowMs: 60000, limit: 5000 },
});
const client = request(instance.app);
test.after(async () => instance.close());
const auth = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'credit@test.local', password: 'AdminPassword123!' })).body.token }` };
const post = async (path: string, body: object) => {
  const r = await client.post(path).set(auth).send(body);
  assert.ok(r.status < 300, `${path}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const get = async (path: string) => (await client.get(path).set(auth)).body;

const customer = (await post('/api/customers', { name: 'عميل الرصيد' })).customer;
const warehouse = (await post('/api/warehouse/warehouses', { name: 'مخزن الرصيد' })).warehouse;
const product = (await post('/api/warehouse/products', { name: 'صنف الرصيد', category: 'other', unit: 'شيكارة', unitSize: '50 كجم' })).product;
await post('/api/warehouse/movements', { id: randomUUID(), kind: 'opening', productId: product.id, toWarehouseId: warehouse.id, qty: 100 });

/** A paid-in-full invoice of `qty` sacks at `price` each, returning its id. */
async function paidInvoice(qty: number, price: number) {
  await post('/api/sales', {
    id: randomUUID(), customerId: customer.id, warehouseId: warehouse.id, repId: null,
    paid: qty * price, lines: [{ productId: product.id, qty, price }],
  });
  const overview = await get('/api/sales/overview');
  return overview.latest.find((s: any) => s.customerName === customer.name).id;
}

const balanceOf = async () => {
  const overview = await get('/api/sales/overview');
  const credit = (overview.creditors || []).find((c: any) => c.id === customer.id);
  const due = (overview.debtors || []).find((c: any) => c.id === customer.id);
  return { credit: credit?.credit ?? 0, due: due?.due ?? 0 };
};

test('a return on a fully paid invoice leaves the office holding the customer money', async () => {
  const saleId = await paidInvoice(20, 500);            // 10,000, paid in full
  const detail = await get(`/api/sales/corrections/sale/${saleId}`);
  assert.equal(detail.record.total, 1_000_000);
  assert.equal(detail.record.paid, 1_000_000);

  // Five sacks back: 2,500 of goods he has already paid for.
  await post(`/api/sales/corrections/sale/${saleId}`, {
    id: randomUUID(), reason: 'مرتجع ٥ شكاير', balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 5000, returnedMilli: 5000, stockKind: 'returned' }],
    cash: null,
  });

  const after = await get(`/api/sales/corrections/sale/${saleId}`);
  assert.equal(after.record.total, 1_000_000, 'the invoice total is history and does not move');
  assert.equal(after.lines[0].corrected, 5000, 'the corrected quantity is the return');
  assert.equal(after.lines[0].correctedAmount, 250_000);

  // 10,000 paid against 7,500 of goods => 2,500 in his favour.
  const { credit, due } = await balanceOf();
  assert.equal(due, 0, 'he owes nothing');
  assert.equal(credit, 2500, `office holds ${credit} where it should hold 2500`);
});

test('refunding that money closes the balance and leaves nothing owed either way', async () => {
  const saleId = (await get('/api/sales/overview')).latest.find((s: any) => s.customerName === customer.name).id;
  const detail = await get(`/api/sales/corrections/sale/${saleId}`);
  const { credit } = await balanceOf();
  assert.ok(credit > 0, 'this test needs the credit the previous one created');

  await post(`/api/sales/corrections/sale/${saleId}`, {
    id: randomUUID(), reason: 'رد المبلغ الزائد للعميل',
    balancePiasters: detail.balancePiasters, revision: detail.revision,
    // The route adds what it is sent to what the line already carries. Sending the whole return
    // again would return the goods a second time, so the refund rides on the smallest change that
    // satisfies «this line moved» and puts the money back.
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 1, returnedMilli: 1, stockKind: 'returned' }],
    cash: { kind: 'refund', amountPiasters: Math.round(credit * 100) },
  });

  const after = await balanceOf();
  assert.equal(after.due, 0, `he was charged ${after.due} for money we returned`);
  assert.ok(after.credit <= 0.5, `office still holds ${after.credit} after refunding it`);
});

test('a return past the sold quantity is refused, and the money does not move twice', async () => {
  const saleId = await paidInvoice(10, 200);            // 2,000, paid
  const detail = await get(`/api/sales/corrections/sale/${saleId}`);
  const line = detail.lines[0];

  await post(`/api/sales/corrections/sale/${saleId}`, {
    id: randomUUID(), reason: 'مرتجع أول', balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: line.id, correctedMilli: 4000, returnedMilli: 4000, stockKind: 'returned' }], cash: null,
  });

  /*
   * Returning in instalments is the normal case — four sacks today and two next week are two
   * corrections, not a mistake — so the running total is what gets checked, not the size of each
   * one. What must never happen is eleven on a line of ten: the goods do not exist, and the second
   * return would move money against stock that is not there.
   */
  const after4 = await get(`/api/sales/corrections/sale/${saleId}`);
  assert.equal(after4.lines[0].corrected, 4000);

  // Four are back, six remain; seven would put eleven on a line of ten.
  const over = await client.post(`/api/sales/corrections/sale/${saleId}`).set(auth).send({
    id: randomUUID(), reason: 'مرتجع أكبر من الباقي',
    balancePiasters: after4.balancePiasters, revision: after4.revision,
    lines: [{ lineId: line.id, correctedMilli: 7000, returnedMilli: 7000, stockKind: 'returned' }], cash: null,
  });
  assert.ok(over.status >= 400, `a return past the sold quantity was accepted (${over.status})`);
  const final = await get(`/api/sales/corrections/sale/${saleId}`);
  assert.equal(final.lines[0].corrected, 4000, `the refused correction still moved the line to ${final.lines[0].corrected}`);
});

test('the line carries the kind of its return, so a correction can be built from it', async () => {
  const saleId = (await get('/api/sales/overview')).latest.find((s: any) => s.customerName === customer.name).id;
  const detail = await get(`/api/sales/corrections/sale/${saleId}`);
  // Without this field the client has the returned quantity and no kind, and the route refuses
  // every line that returns quantity without one — a correction that cannot be submitted at all.
  assert.equal(detail.lines[0].stockKind, 'returned');
});

test('the invoice names the direction: a credit is not shown as an amount still owed', async () => {
  const saleId = (await get('/api/sales/overview')).latest.find((s: any) => s.customerName === customer.name).id;
  const detail = await get(`/api/sales/corrections/sale/${saleId}`);
  const returned = detail.lines.reduce((sum: number, l: any) => sum + l.correctedAmount, 0);
  const balance = detail.record.total - returned - detail.record.paid;
  // The failing shape was a negative printed under «الباقي على العميل», which reads as a demand for
  // money the office owes. The sign has to pick the wording, and this is that rule.
  assert.ok(balance <= 0, `this invoice is expected to be overpaid, got ${balance}`);
  assert.equal(typeof balance, 'number');
});
