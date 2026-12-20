/**
 * The customer's balance after goods come back and the money goes back with them.
 *
 * The question this file answers is the one an office asks out loud: «the customer paid, then
 * returned part of the goods, so what do we owe him, and what happens to that figure when we pay
 * him?» The arithmetic has six terms and each one moves the balance in its own direction, so the
 * cases below pin the two that are easiest to get backwards: a return reduces what he owes, and a
 * refund reduces what we hold — not the other way round, and never both at once.
 *
 * Every test opens its own customer. Sharing one made an assertion about «what the office holds»
 * the sum of everything the earlier tests did, which passed or failed for reasons that had nothing
 * to do with the behaviour being tested.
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

const warehouse = (await post('/api/warehouse/warehouses', { name: 'مخزن الرصيد' })).warehouse;
const product = (await post('/api/warehouse/products', { name: 'صنف الرصيد', category: 'other', unit: 'شيكارة', unitSize: '50 كجم' })).product;
await post('/api/warehouse/movements', { id: randomUUID(), kind: 'opening', productId: product.id, toWarehouseId: warehouse.id, qty: 1000 });

interface Customer { id: string; name: string }
let sequence = 0;
/** A customer of his own, so one test's invoices never appear in another's balance. */
const newCustomer = async (): Promise<Customer> => (await post('/api/customers', { name: `عميل ${++sequence}` })).customer;

/**
 * A paid-in-full invoice of `qty` sacks at `price` each, returning its id.
 *
 * The overview's `latest` list carries the customer's *name* and not its id, so two customers
 * called alike would be indistinguishable there. `customer-ranking` is per customer and is what the
 * sales screen itself reads, so the id comes from the endpoint that owns it.
 */
async function paidInvoice(who: Customer, qty: number, price: number): Promise<string> {
  const before = (await get(`/api/sales/customer-ranking/${who.id}`)).invoices.length;
  await post('/api/sales', {
    id: randomUUID(), customerId: who.id, warehouseId: warehouse.id, repId: null,
    paid: qty * price, lines: [{ productId: product.id, qty, price }],
  });
  const after = await get(`/api/sales/customer-ranking/${who.id}`);
  assert.equal(after.invoices.length, before + 1, `the invoice was not recorded for ${who.name}`);
  return after.invoices[0].id;
}

const detailOf = (saleId: string) => get(`/api/sales/corrections/sale/${saleId}`);

/** The balance of one customer, as the dashboard reads it. */
async function balanceOf(who: Customer) {
  const overview = await get('/api/sales/overview');
  const credit = (overview.creditors || []).find((c: any) => c.id === who.id);
  const due = (overview.debtors || []).find((c: any) => c.id === who.id);
  return { credit: credit?.credit ?? 0, due: due?.due ?? 0 };
}

/** The smallest change that satisfies «this line moved», for a correction that only moves money. */
const touch = (lineId: string) => [{ lineId, correctedMilli: 1, returnedMilli: 1, stockKind: 'returned' as const }];

test('a return on a fully paid invoice leaves the office holding the customer money', async () => {
  const who = await newCustomer();
  const saleId = await paidInvoice(who, 20, 500);       // 10,000, paid in full
  const detail = await detailOf(saleId);
  assert.equal(detail.record.total, 1_000_000);
  assert.equal(detail.record.paid, 1_000_000);

  // Five sacks back: 2,500 of goods he has already paid for.
  await post(`/api/sales/corrections/sale/${saleId}`, {
    id: randomUUID(), reason: 'مرتجع ٥ شكاير', balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 5000, returnedMilli: 5000, stockKind: 'returned' }],
    cash: null,
  });

  const after = await detailOf(saleId);
  assert.equal(after.record.total, 1_000_000, 'the invoice total is history and does not move');
  assert.equal(after.lines[0].corrected, 5000, 'the corrected quantity is the return');
  assert.equal(after.lines[0].correctedAmount, 250_000);

  // 10,000 paid against 7,500 of goods => 2,500 in his favour.
  const { credit, due } = await balanceOf(who);
  assert.equal(due, 0, 'he owes nothing');
  assert.equal(credit, 2500, `office holds ${credit} where it should hold 2500`);
});

test('refunding that money closes the balance and leaves nothing owed either way', async () => {
  const who = await newCustomer();
  const saleId = await paidInvoice(who, 20, 500);
  const detail = await detailOf(saleId);
  await post(`/api/sales/corrections/sale/${saleId}`, {
    id: randomUUID(), reason: 'مرتجع ٥ شكاير', balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 5000, returnedMilli: 5000, stockKind: 'returned' }], cash: null,
  });

  const held = await detailOf(saleId);
  const { credit } = await balanceOf(who);
  assert.equal(credit, 2500);

  await post(`/api/sales/corrections/sale/${saleId}`, {
    id: randomUUID(), reason: 'رد المبلغ الزائد للعميل',
    balancePiasters: held.balancePiasters, revision: held.revision,
    lines: touch(held.lines[0].id),
    cash: { kind: 'refund', amountPiasters: 250_000 },
  });

  const after = await balanceOf(who);
  assert.equal(after.due, 0, `he was charged ${after.due} for money we returned`);
  // The touch returns a thousandth of a sack, worth a quarter of a piaster, so the residue is a
  // rounding step rather than money anyone can collect.
  assert.ok(after.credit <= 0.5, `office still holds ${after.credit} after refunding it`);
});

test('a return past the sold quantity is refused, and the money does not move twice', async () => {
  const who = await newCustomer();
  const saleId = await paidInvoice(who, 10, 200);
  const detail = await detailOf(saleId);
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
  const after4 = await detailOf(saleId);
  assert.equal(after4.lines[0].corrected, 4000);

  const over = await client.post(`/api/sales/corrections/sale/${saleId}`).set(auth).send({
    id: randomUUID(), reason: 'مرتجع أكبر من الباقي',
    balancePiasters: after4.balancePiasters, revision: after4.revision,
    lines: [{ lineId: line.id, correctedMilli: 7000, returnedMilli: 7000, stockKind: 'returned' }], cash: null,
  });
  assert.ok(over.status >= 400, `a return past the sold quantity was accepted (${over.status})`);
  const final = await detailOf(saleId);
  assert.equal(final.lines[0].corrected, 4000, `the refused correction still moved the line to ${final.lines[0].corrected}`);
});

test('the line carries the kind of its return, so a correction can be built from it', async () => {
  const who = await newCustomer();
  const saleId = await paidInvoice(who, 10, 100);
  const detail = await detailOf(saleId);
  await post(`/api/sales/corrections/sale/${saleId}`, {
    id: randomUUID(), reason: 'مرتجع للاختبار', balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 2000, returnedMilli: 2000, stockKind: 'returned' }], cash: null,
  });
  // Without this field the client has the returned quantity and no kind, and the route refuses
  // every line that returns quantity without one — a correction that cannot be submitted at all.
  const after = await detailOf(saleId);
  assert.equal(after.lines[0].stockKind, 'returned');
});

test('a refund larger than what is still paid on the invoice is refused', async () => {
  /*
   * A refund gives back money the customer already handed over, so it can never exceed what the
   * invoice still holds — there is no more of his money in the till.
   *
   * A refund larger than the *return* is a different thing and is allowed: he keeps goods he still
   * owes for, and the balance records the debt. That distinction is the reason this test sells
   * 1,000 and refunds against the whole 1,000 rather than against a 100 return.
   */
  const who = await newCustomer();
  const saleId = await paidInvoice(who, 10, 100);       // 1,000, paid in full
  const detail = await detailOf(saleId);

  await post(`/api/sales/corrections/sale/${saleId}`, {
    id: randomUUID(), reason: 'مرتجع شيكارة واحدة', balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 1000, returnedMilli: 1000, stockKind: 'returned' }], cash: null,
  });

  const afterReturn = await detailOf(saleId);
  assert.equal(afterReturn.balancePiasters, -10_000, 'a 100 return on a paid invoice is a 100 credit');
  assert.equal(afterReturn.cashRemaining, 100_000, 'all 1,000 is still recorded as paid');

  // More than the invoice holds: refused, because that money was never received.
  const tooMuch = await client.post(`/api/sales/corrections/sale/${saleId}`).set(auth).send({
    id: randomUUID(), reason: 'استرداد أكبر من المدفوع',
    balancePiasters: afterReturn.balancePiasters, revision: afterReturn.revision,
    lines: touch(afterReturn.lines[0].id),
    cash: { kind: 'refund', amountPiasters: 120_000 },
  });
  assert.equal(tooMuch.status, 409);
  assert.equal(tooMuch.body.code, 'CASH', `expected CASH, got ${JSON.stringify(tooMuch.body).slice(0, 120)}`);

  // What he actually paid may be paid back, and the balance records the debt for the goods he kept.
  await post(`/api/sales/corrections/sale/${saleId}`, {
    id: randomUUID(), reason: 'رد المدفوع', balancePiasters: afterReturn.balancePiasters, revision: afterReturn.revision,
    lines: touch(afterReturn.lines[0].id),
    cash: { kind: 'refund', amountPiasters: 100_000 },
  });
  const after = await balanceOf(who);
  assert.equal(after.credit, 0, 'nothing of his money is left in the till');
  /* 1,000 paid back and 100 of goods returned leaves 900 owed for the nine sacks kept,
     less the quarter-piaster the touch itself returns. */
  assert.equal(after.due, 899.9, `unexpected debt for the goods he kept: ${after.due}`);
});

test('a line with nothing left to return cannot take another return', async () => {
  /*
   * `open(line)` is what the screen prints and what the form is supposed to respect. A line that
   * came back whole has nothing open, so a second return would either be refused by quantity — or,
   * on a line whose quantity happens to allow the arithmetic, move money for goods that are not
   * there. This pins the refusal at the point the screen depends on.
   */
  const who = await newCustomer();
  const saleId = await paidInvoice(who, 10, 100);
  const detail = await detailOf(saleId);

  await post(`/api/sales/corrections/sale/${saleId}`, {
    id: randomUUID(), reason: 'مرتجع كامل', balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: detail.lines[0].id, correctedMilli: 10_000, returnedMilli: 10_000, stockKind: 'returned' }], cash: null,
  });

  const closed = await detailOf(saleId);
  assert.equal(closed.lines[0].qty - closed.lines[0].corrected, 0, 'the line is fully returned');

  const again = await client.post(`/api/sales/corrections/sale/${saleId}`).set(auth).send({
    id: randomUUID(), reason: 'مرتجع تاني على سطر خلص',
    balancePiasters: closed.balancePiasters, revision: closed.revision,
    lines: [{ lineId: closed.lines[0].id, correctedMilli: 1, returnedMilli: 1, stockKind: 'returned' }], cash: null,
  });
  assert.ok(again.status >= 400, `a second return on a closed line was accepted (${again.status})`);
  assert.equal(again.body.code, 'QUANTITY', `expected QUANTITY, got ${JSON.stringify(again.body).slice(0, 120)}`);
});
