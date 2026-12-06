import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * An order the customer no longer wants has nowhere to go.
 *
 * The office queue is defined as «sent or priced, and no invoice yet». That set only shrinks when
 * an invoice is written for the order. Nothing in the running server moves an order out of it:
 * `patch` is the engineer's and only touches drafts, `send` moves draft to sent, `/price` is a 410,
 * and no cancel or dismiss route exists. So an order the customer cancelled — or one sent by
 * mistake to the wrong customer — stays in the queue, in the «الطلبيات (N مستنية)» tab count, and
 * in the daily alert «طلبيات مستنية فاتورة», for the rest of the installation's life.
 *
 * The count is not cosmetic. It is how the office decides what still needs a phone call.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'life@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'life@test.local', password: 'AdminPassword123!' })).body.token}` };
const stamp = Date.now();

const PASSWORD = 'Rep1234!Rep';
const createRep = async (n: number) => {
  const email = `rep.life.${stamp}.${n}@test.local`;
  const user = await client.post('/api/reps').set(office)
    .send({ region: 'منطقة اختبار', name: `مهندس دورة ${stamp}-${n}`, email, password: PASSWORD });
  assert.equal(user.status, 201, JSON.stringify(user.body));
  const login = await client.post('/api/auth/login').send({ email, password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { id: user.body.user.id as string, auth: { Authorization: `Bearer ${login.body.token}`, 'X-Mandoub-Client': 'rep' } };
};
const createCustomer = async (repId: string, n: number) => {
  const created = await client.post('/api/customers').set(office)
    .send({ name: `عميل دورة ${stamp}-${n}`, phone: `0100000${String(90000 + n)}`, governorate: 'الاسكندرية', district: 'المنتزه', village: 'x', repId });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.customer.id as string;
};
/** A sent order with free-text recommendation and no priced lines — the shape the phone sends. */
const sentOrder = async (auth: Record<string, string>, customerId: string) => {
  const id = randomUUID();
  const response = await client.post('/api/orders').set(auth)
    .send({ id, customerId, notes: '', recommendation: `ترشيح ${stamp}`, lines: [], send: true });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return id;
};
/**
 * What the office tab and the daily alert both count, read from the route that serves them.
 *
 * Asking the endpoint rather than re-deriving the queue in SQL here is deliberate: the bug was that
 * the queue's definition had no way out of it, and a copy of that definition in the test would keep
 * answering the old way after the fix.
 */
const waitingForInvoice = async () => Number((await client.get('/api/work-priorities').set(office)).body.orderCount);
const waitingOrderIds = async () => ((await client.get('/api/work-priorities').set(office)).body.waitingOrders as Array<{ id: string }>).map(row => row.id);

test('an order the customer cancelled can be taken out of the queue waiting for an invoice', async () => {
  const rep = await createRep(1);
  const customerId = await createCustomer(rep.id, 1);
  const orderId = await sentOrder(rep.auth, customerId);
  assert.deepEqual(await waitingOrderIds(), [orderId], 'the order is waiting for an invoice');

  /*
   * The customer changed his mind before the office wrote it up. Every office ERP has this
   * transition — the agreement existed and then it did not. Without it the queue only grows.
   */
  const cancelled = await client.post(`/api/orders/${orderId}/cancel`).set(office)
    .send({ reason: 'العميل رجع في الطلبية قبل الفاتورة' });

  assert.equal(cancelled.status, 200,
    `cancelling a waiting order must be possible; the server answered ${cancelled.status}: ${JSON.stringify(cancelled.body)}`);
  assert.equal(await waitingForInvoice(), 0, 'and it no longer waits for an invoice');
});

test('an order that already has an invoice cannot be cancelled', async () => {
  /*
   * Once the invoice exists it is the document: cancelling the order underneath it would leave a
   * sale pointing at an order the office believes never happened. The refusal names the route that
   * actually undoes it — a sale correction — instead of leaving the operator to guess.
   */
  const rep = await createRep(2);
  const customerId = await createCustomer(rep.id, 2);
  const orderId = await sentOrder(rep.auth, customerId);
  assert.equal(await waitingForInvoice(), 1);

  const warehouse = await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن دورة ${stamp}` });
  assert.equal(warehouse.status, 201, JSON.stringify(warehouse.body));
  const product = await client.post('/api/warehouse/products').set(office).send({ name: `صنف دورة ${stamp}`, category: 'other', unit: 'شيكارة' });
  assert.equal(product.status, 201, JSON.stringify(product.body));
  const productId = product.body.product.id as string;
  await client.post('/api/warehouse/movements').set(office)
    .send({ id: randomUUID(), kind: 'opening', productId, toWarehouseId: warehouse.body.warehouse.id, qty: 100 });

  const invoice = await client.post('/api/sales').set(office).send({
    id: randomUUID(), customerId, warehouseId: warehouse.body.warehouse.id, orderId, paid: 0,
    lines: [{ productId, qty: 2, price: 100 }],
  });
  assert.equal(invoice.status, 201, JSON.stringify(invoice.body));
  assert.equal(await waitingForInvoice(), 0, 'invoicing is what empties the queue');

  const cancelled = await client.post(`/api/orders/${orderId}/cancel`).set(office).send({ reason: 'محاولة إلغاء بعد الفاتورة' });
  assert.equal(cancelled.status, 409, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.code, 'ORDER_INVOICED');
  assert.match(cancelled.body.error, /مرتجع بيع/, 'and the refusal points at the route that undoes a sale');
});

test('the engineer cannot cancel an order in the office queue, and a reason is required', async () => {
  const rep = await createRep(3);
  const customerId = await createCustomer(rep.id, 3);
  const orderId = await sentOrder(rep.auth, customerId);

  const byRep = await client.post(`/api/orders/${orderId}/cancel`).set(rep.auth).send({ reason: 'المهندس بيحاول يلغي' });
  assert.equal(byRep.status, 403, 'the queue is the office’s: the engineer withdrew it by drafting, not here');

  const noReason = await client.post(`/api/orders/${orderId}/cancel`).set(office).send({ reason: 'لأ' });
  assert.equal(noReason.status, 400, JSON.stringify(noReason.body));
  assert.equal(noReason.body.code, 'CANCEL_REASON');

  const shortReason = await client.post(`/api/orders/${orderId}/cancel`).set(office).send({});
  assert.equal(shortReason.status, 400, 'a cancellation is signed, never blank');
  assert.equal(await waitingForInvoice(), 1, 'and none of the refusals took the order out of the queue');

  // The same cancellation twice is not two decisions; the second answers as a replay.
  const first = await client.post(`/api/orders/${orderId}/cancel`).set(office).send({ reason: 'العميل غيّر رأيه' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.duplicate, false);
  const again = await client.post(`/api/orders/${orderId}/cancel`).set(office).send({ reason: 'العميل غيّر رأيه' });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.duplicate, true, 'a retry is acknowledged, not counted twice');
  assert.equal(await waitingForInvoice(), 0);
});

test('a cancelled order cannot be invoiced afterwards', async () => {
  /*
   * The cancellation exists to close an agreement the office will not write up. If an invoice could
   * still be written against the order, the cancellation would be a label rather than a decision —
   * and the two screens would disagree about whether the order happened. The sale is refused, and
   * the sentence says what to do instead: a new order if the customer changed his mind back.
   */
  const rep = await createRep(4);
  const customerId = await createCustomer(rep.id, 4);
  const orderId = await sentOrder(rep.auth, customerId);

  const warehouse = await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن إلغاء ${stamp}` });
  assert.equal(warehouse.status, 201, JSON.stringify(warehouse.body));
  const warehouseId = warehouse.body.warehouse.id as string;
  const product = await client.post('/api/warehouse/products').set(office).send({ name: `صنف إلغاء ${stamp}`, category: 'other', unit: 'شيكارة' });
  assert.equal(product.status, 201, JSON.stringify(product.body));
  const productId = product.body.product.id as string;
  await client.post('/api/warehouse/movements').set(office)
    .send({ id: randomUUID(), kind: 'opening', productId, toWarehouseId: warehouseId, qty: 100 });

  const cancelled = await client.post(`/api/orders/${orderId}/cancel`).set(office).send({ reason: 'اتبعتت لعميل غلط' });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));

  const invoice = await client.post('/api/sales').set(office).send({
    id: randomUUID(), customerId, warehouseId, orderId, paid: 0,
    lines: [{ productId, qty: 2, price: 100 }],
  });
  assert.equal(invoice.status, 409, JSON.stringify(invoice.body));
  assert.equal(invoice.body.code, 'ORDER_CANCELLED');
  assert.match(invoice.body.error, /طلبية جديدة/, 'and the refusal says what to do instead');
});

test('the "all" list marks a cancelled order instead of showing it as still waiting', async () => {
  /*
   * The queue excludes a cancelled order, but the «الكل» tab still lists it — and every row in that
   * list carried `sold: false` and nothing else. The screen drew «مستنية فاتورة» from that, so a
   * cancelled order looked exactly like a live one and the office kept trying to invoice it (which
   * the sale route then refused with ORDER_CANCELLED, a dead end on a screen that offered the
   * button). The row has to say what it is, and why.
   */
  const rep = await createRep(5);
  const customerId = await createCustomer(rep.id, 5);
  const orderId = await sentOrder(rep.auth, customerId);

  const before = (await client.get('/api/orders?limit=50').set(office)).body.orders.find((row: { id: string }) => row.id === orderId);
  assert.equal(before.cancelled, false, 'a live order is not marked cancelled');
  assert.equal(before.cancelReason, '', 'and carries no cancellation reason');

  const reason = 'العميل طلب تأجيل لشهر جاي';
  const cancelled = await client.post(`/api/orders/${orderId}/cancel`).set(office).send({ reason });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));

  const after = (await client.get('/api/orders?limit=50').set(office)).body.orders.find((row: { id: string }) => row.id === orderId);
  assert.ok(after, 'the order stays in the history: it was an agreement someone made');
  assert.equal(after.cancelled, true, 'but the row says it was cancelled');
  assert.equal(after.cancelReason, reason, 'and carries the reason the manager signed');
  assert.ok(after.cancelledAt, 'and when');
  assert.equal(after.sold, false, 'a cancelled order never became a sale');
});
