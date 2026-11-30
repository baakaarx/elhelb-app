import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { deliverOrderSafely, isConfirmedOrderResponse } from '../../mobile/src/orderDelivery.js';
import type { OrderInput } from '../../mobile/src/types.js';

/**
 * The order workflow, from the press in the field to the stamp at the desk.
 *
 * Two authors write one row and neither can touch the other's half: the engineer books items and
 * quantities against a customer from his own list (never a name he typed, the visit rule again), and
 * only the office can put prices on it — numbers the phone must never see. Every refusal here is
 * deliberately a sentence a field engineer can act on without a phone call to the office.
 */
const config = {
  dbPath: ':memory:', production: false, retentionDays: 30, timezone: 'Africa/Cairo',
  adminEmail: 'admin@orders.test', adminPassword: 'TestPassword123!', allowedOrigins: [], port: 0,
  loginAccountLimit: 500, loginRateLimit: { windowMs: 60000, limit: 5000 },
};
const instance = createApp(config);
const { app, store } = instance;
const client = request(app);
test.after(async () => { await instance.close(); });

async function login(email: string, password: string, kind: 'admin' | 'rep' = 'admin') {
  const res = await client.post('/api/auth/login').send({ email, password });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { Authorization: `Bearer ${res.body.token as string}`, 'X-Mandoub-Client': kind };
}
const admin = await login(config.adminEmail, config.adminPassword);
const PASSWORD = 'Rep1234!Rep';

async function makeRep(name: string) {
  const email = `rep.${randomUUID().slice(0, 8)}@orders.test`;
  const created = await client.post('/api/reps').set(admin).send({ region: 'منطقة اختبار', name, email, password: PASSWORD });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return { id: created.body.user.id as string, name, email, auth: await login(email, PASSWORD, 'rep') };
}
const repA = await makeRep('مصطفى كامل');
const repB = await makeRep('سعيد البحر');

async function bookCustomer(repId: string | null, name: string, priceTierId?: string | null) {
  const res = await client.post('/api/customers').set(admin).send({ name, repId, phone: '01000000000', governorate: 'الغربية', district: 'طنطا', ...(priceTierId !== undefined ? { priceTierId } : {}) });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.customer.id as string;
}
const tiers = (await client.get('/api/price-tiers').set(admin)).body.tiers as Array<{ id: string; name: string }>;
const wholesale = tiers[0];
async function makeProduct(name: string, unit: string, price: number | null) {
  const res = await client.post('/api/products').set(admin).send({
    name, unit, category: 'fertilizer', unitSize: '٥٠ كجم',
    ...(price === null ? {} : { prices: [{ tierId: wholesale.id, price }] }),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.product.id as string;
}
const urea = await makeProduct('يوريا', 'شيكارة', 120);
const dap = await makeProduct('داب', 'شيكارة', 150);

const customerA = await bookCustomer(repA.id, 'مزرعة التل', wholesale.id);
const customerB = await bookCustomer(repB.id, 'مزرعة السهل');
const customerPool = await bookCustomer(null, 'عميل الشركة');
const customerStopped = await bookCustomer(repA.id, 'عميل موقوف');
await client.patch(`/api/customers/${customerStopped}`).set(admin).send({ active: false });

const createOrder = (rep: { auth: Record<string, string> }, body: Record<string, unknown> = {}) =>
  client.post('/api/orders').set(rep.auth).send({ id: randomUUID(), customerId: customerA, lines: [{ productId: urea, qty: 3 }], ...body });

test('the engineer writes the order against his own customer and the office queue lights up', async () => {
  const res = await createOrder(repA, { notes: 'التسليم السبت' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.order.status, 'sent', 'a press in the field means «send this»');
  assert.equal(res.body.order.customerName, 'مزرعة التل', 'the name comes from the book, not from the request');
  assert.equal(res.body.order.lines[0].productName, 'يوريا');
  assert.equal(res.body.order.lines[0].unit, 'شيكارة');
  assert.equal(res.body.order.lines[0].unitSize, '٥٠ كجم', 'the pack is frozen with the line');
  assert.equal('price' in res.body.order.lines[0], false, 'the phone does not even receive the key');
  assert.equal('total' in res.body.order, false, 'same for the total');

  const queue = await client.get('/api/orders?status=sent').set(admin);
  assert.equal(queue.body.orders.length, 1);
  assert.equal(queue.body.orders[0].repName, repA.name);
  assert.equal('suggestedPrice' in queue.body.orders[0].lines[0],false,'order recommendations never show prices');
  assert.equal(queue.body.orders[0].customerTierName, wholesale.name);
  const overview = await client.get('/api/overview').set(admin);
  assert.equal(overview.body.sentOrders, 1, 'the badge counts what waits');
  const alerts = await client.get('/api/alerts').set(admin);
  assert.ok(alerts.body.alerts.some((a: any) => a.code === 'orders_awaiting_pricing'), 'the alert feed says so too');
});

test('an order is booked on the book, never on a name typed in the street', async () => {
  const ghost = await createOrder(repA, { customerId: randomUUID() });
  assert.equal(ghost.status, 400);
  assert.equal(ghost.body.code, 'CUSTOMER_NOT_FOUND');
  const other = await createOrder(repA, { customerId: customerB });
  assert.equal(other.status, 403, 'the office decides who serves whom, and the route enforces it');
  const pooled = await createOrder(repA, { customerId: customerPool });
  assert.equal(pooled.status, 403, 'a company-list customer is not his until the office hands him over');
  const stopped = await createOrder(repA, { customerId: customerStopped });
  assert.equal(stopped.status, 409);
  assert.equal(stopped.body.code, 'CUSTOMER_INACTIVE');
  // A field order is not a visit: no shift, no GPS, no open-visit lock — a phone call from the road is paperwork enough.
  const noShift = await createOrder(repA);
  assert.equal(noShift.status, 201, 'no shift is open for repA yet and the order still lands');
  const typed = await createOrder(repA, { customerName: 'محمود' } as Record<string, unknown>);
  assert.equal(typed.status, 400, 'the old payload with a hand-typed name is refused, not ignored silently');
});

test('lines are one per item, counted in whole units, and real', async () => {
  const twice = await createOrder(repA, { lines: [{ productId: urea, qty: 1 }, { productId: urea, qty: 2 }] });
  assert.equal(twice.status, 400);
  assert.match(twice.body.error, /متكرر/);
  const zero = await createOrder(repA, { lines: [{ productId: urea, qty: 0 }] });
  assert.equal(zero.status, 400);
  const negative = await createOrder(repA, { lines: [{ productId: urea, qty: -5 }] });
  assert.equal(negative.status, 400);
  const huge = await createOrder(repA, { lines: [{ productId: urea, qty: 100001 }] });
  assert.equal(huge.status, 400, 'the fat finger is stopped by the schema, not by the warehouse');
  const empty = await createOrder(repA, { lines: [] });
  assert.equal(empty.status, 400);
  const phantom = await createOrder(repA, { lines: [{ productId: randomUUID(), qty: 1 }] });
  assert.equal(phantom.status, 400);
  assert.match(phantom.body.error, /مش موجود/);
  const stopped = await makeProduct('نترات', 'شيكارة', 100);
  await client.patch(`/api/products/${stopped}`).set(admin).send({ active: false });
  const shelved = await createOrder(repA, { lines: [{ productId: stopped, qty: 1 }] });
  assert.equal(shelved.status, 400, 'a stopped item cannot enter a new order');
  assert.match(shelved.body.error, /موقوف/);
});

test('a replayed send is the same order, not a second agreement', async () => {
  const id = randomUUID();
  const first = await createOrder(repA, { id, lines: [{ productId: urea, qty: 2 }, { productId: dap, qty: 1 }] });
  assert.equal(first.status, 201);
  const again = await createOrder(repA, { id, lines: [{ productId: urea, qty: 2 }, { productId: dap, qty: 1 }] });
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  const lines = store.all('SELECT id FROM order_lines WHERE order_id=?', id);
  assert.equal(lines.length, 2, 'the office prices two lines, not four');
  const thief = await createOrder(repB, { id });
  assert.equal(thief.status, 409, 'another owner cannot replay his way into somebody else\'s order');
});

test('a lost response after commit replays the saved id without a second order or alert', async () => {
  const input: OrderInput = { id: randomUUID(), customerId: customerA, notes: 'انقطاع بعد الحفظ', send: true, lines: [{ productId: urea, qty: 2 }] };
  let queued: (OrderInput & { recordedAt: number }) | undefined;
  const before = Number((store.get("SELECT COUNT(*) AS c FROM audit_log WHERE action='order.notification'") as any).c);
  const result = await deliverOrderSafely(input, {
    async save(value) { queued = value; },
    async send(value) {
      const first = await client.post('/api/orders').set(repA.auth).send(value);
      assert.equal(first.status, 201);
      assert.equal(isConfirmedOrderResponse(value, first.body), true);
      throw Object.assign(new Error('response lost after commit'), { status: 0 });
    },
    async remove() { queued = undefined; },
  });
  assert.equal(result.status, 'queued');
  assert.ok(queued);
  const replay = await client.post('/api/orders').set(repA.auth).send(queued);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  assert.equal(isConfirmedOrderResponse(queued, replay.body), true);
  assert.equal((store.get('SELECT COUNT(*) AS c FROM orders WHERE id=?', input.id) as any).c, 1);
  assert.equal((store.get('SELECT COUNT(*) AS c FROM order_lines WHERE order_id=?', input.id) as any).c, 1);
  assert.equal(Number((store.get("SELECT COUNT(*) AS c FROM audit_log WHERE action='order.notification'") as any).c), before + 1);
  const office = await client.get('/api/orders?status=sent').set(admin);
  assert.ok(office.body.orders.some((row: any) => row.id === input.id));
});

test('a draft waits on the phone; a sent order belongs to the office', async () => {
  const draft = await createOrder(repA, { send: false });
  assert.equal(draft.status, 201);
  assert.equal(draft.body.order.status, 'draft');
  const patched = await client.patch(`/api/orders/${draft.body.order.id}`).set(repA.auth)
    .send({ notes: 'اتصل تاني الصبح', lines: [{ productId: dap, qty: 4 }] });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.order.lines.length, 1);
  assert.equal(patched.body.order.lines[0].productName, 'داب', 'the whole list is replaced, so a stale line cannot survive an edit');
  const bad = await client.patch(`/api/orders/${draft.body.order.id}`).set(repA.auth).send({});
  assert.equal(bad.status, 400, 'an edit with nothing to edit says so');
  const sent = await client.post(`/api/orders/${draft.body.order.id}/send`).set(repA.auth).send({});
  assert.equal(sent.status, 200);
  assert.equal(sent.body.order.status, 'sent');
  const resend = await client.post(`/api/orders/${draft.body.order.id}/send`).set(repA.auth).send({});
  assert.equal(resend.body.duplicate, true, 'a queue that replays the send is told the truth, twice');
  const lateEdit = await client.patch(`/api/orders/${draft.body.order.id}`).set(repA.auth).send({ notes: 'غيّرت رأيي' });
  assert.equal(lateEdit.status, 409, 'what the office may already be pricing cannot move under them');
  const otherPhone = await client.patch(`/api/orders/${draft.body.order.id}`).set(repB.auth).send({ notes: 'أنا' });
  assert.equal(otherPhone.status, 404, 'not his order, not even found');
});

test('an order held through the night arrives marked, an older one does not arrive at all', async () => {
  const fresh = await createOrder(repA, { recordedAt: Date.now() - 3 * 3600000 });
  assert.equal(fresh.status, 201);
  assert.equal(fresh.body.recordedOffline, true);
  const stale = await createOrder(repA, { recordedAt: Date.now() - 8 * 24 * 3600000 });
  assert.equal(stale.status, 422);
  assert.equal(stale.body.code, 'OFFLINE_ORDER_REJECTED');
  const future = await createOrder(repA, { recordedAt: Date.now() + 10 * 60000 });
  assert.equal(future.status, 422, 'the phone clock may be wrong but it may not lead');
});

test('order pricing is disabled for all roles; recommendation stays unchanged', async () => {
  const order=await createOrder(repA,{lines:[{productId:urea,qty:2},{productId:dap,qty:1}]});
  const orderId=order.body.order.id as string;
  const before=(await client.get('/api/overview').set(admin)).body.sentOrders;
  const byPhone=await client.post(`/api/orders/${orderId}/price`).set(repA.auth).send({lines:[{productId:urea,price:120}]});
  assert.equal(byPhone.status,403);
  for(const body of [{lines:[]},{lines:[{productId:urea,price:120},{productId:dap,price:140}]}]){
    const r=await client.post(`/api/orders/${orderId}/price`).set(admin).send(body);
    assert.equal(r.status,410);assert.equal(r.body.code,'ORDER_PRICING_DISABLED');
  }
  const lines=store.all('SELECT qty,price,tier_id AS tierId FROM order_lines WHERE order_id=? ORDER BY position',orderId);
  assert.deepEqual(lines.map(l=>l.qty),[2,1]);assert.ok(lines.every(l=>l.price===null&&l.tierId===null));
  assert.equal((await client.get('/api/overview').set(admin)).body.sentOrders,before);
  const phoneView=await client.get('/api/orders?limit=300').set(repA.auth);
  const seen=phoneView.body.orders.find((o:any)=>o.id===orderId);assert.equal(seen.status,'sent');assert.equal('total' in seen,false);assert.equal('price' in seen.lines[0],false);
});

test('customer tier never adds a price to the office recommendation',async()=>{
 const noTier=await bookCustomer(repA.id,'عميل بدون نوع',null);const order=await createOrder(repA,{customerId:noTier});
 const queue=await client.get(`/api/orders?repId=${repA.id}&limit=300`).set(admin);const mine=queue.body.orders.find((o:any)=>o.id===order.body.order.id);
 assert.equal('suggestedPrice' in mine.lines[0],false);assert.equal('price' in mine.lines[0],false);assert.equal('total' in mine,false);
});

test('the visit is a link, not a parent', async () => {
  const wrong = await createOrder(repA, { visitId: randomUUID() });
  assert.equal(wrong.status, 400, 'a visit id that is nobody\'s is refused, not stored dangling');
  assert.equal(wrong.body.code, 'VISIT_NOT_YOURS');
});

test('an order outlives the GPS trail it was written in', async () => {
  const shift = await client.post('/api/shifts/start').set(repA.auth)
    .send({ consentVersion: '1.0', deviceId: 'dev-orders', location: { lat: 31.2, lng: 29.9, accuracy: 8 } });
  assert.equal(shift.status, 200, JSON.stringify(shift.body));
  const visit = await client.post('/api/visits/check-in').set(repA.auth)
    .send({ id: randomUUID(), customerId: customerA, purpose: 'order', notes: '', location: { lat: 31.2, lng: 29.9, accuracy: 8 } });
  assert.equal(visit.status, 201, JSON.stringify(visit.body));
  const visitId = visit.body.visit.id as string;
  const anotherCustomer = await bookCustomer(repA.id, 'عميل تاني');
  const mismatched = await createOrder(repA, { visitId, customerId: anotherCustomer });
  assert.equal(mismatched.status, 400, 'زيارة عميل آخر لا تُربط بالطلبية');
  const order = await createOrder(repA, { visitId });
  assert.equal(order.body.order.visitId,visitId,'the engineer can verify the linked visit before clearing the saved order');
  assert.equal(order.status, 201);
  const blockedDelete = await client.delete(`/api/customers/${anotherCustomer}`).set(admin);
  assert.equal(blockedDelete.status, 200);
  const orderId = order.body.order.id as string;
  const old = Date.now() - 400 * 86400000;
  store.run('UPDATE visits SET created_at=?, checked_in_at=? WHERE id=?', old, old, visitId);
  store.run('UPDATE orders SET created_at=?, sent_at=? WHERE id=?', old, old, orderId);
  store.run('UPDATE order_lines SET created_at=? WHERE order_id=?', old, orderId);
  store.run(`UPDATE shifts SET ended_at=?, started_at=? WHERE user_id=? AND ended_at IS NULL`, old, old, repA.id);
  store.cleanup(30);
  assert.ok(!store.get('SELECT id FROM visits WHERE id=?', visitId), 'retention swept the visit, as it promises');
  const survivor = store.get('SELECT visit_id AS visitId, status FROM orders WHERE id=?', orderId) as { visitId: string | null; status: string } | undefined;
  assert.ok(survivor, 'the promise made inside it is not swept with the trail');
  assert.equal(survivor.visitId, null, 'it only stops pointing at a row that is gone');
  assert.equal(survivor.status, 'sent', 'and the office still has to price it');
});

test('drafts are private and cannot be sent after the customer is moved or an item is stopped', async () => {
  const customer = await bookCustomer(repA.id, `عميل مسودة ${randomUUID().slice(0, 8)}`);
  const product = await makeProduct(`صنف مسودة ${randomUUID().slice(0, 8)}`, 'عبوة', null);
  const draft = await createOrder(repA, { customerId: customer, send: false, lines: [{ productId: product, qty: 1 }] });
  assert.equal(draft.status, 201);
  const id = draft.body.order.id as string;
  const office = await client.get('/api/orders?status=draft').set(admin);
  assert.equal(office.status, 200);
  assert.ok(!office.body.orders.some((row: any) => row.id === id));
  assert.ok((await client.get('/api/orders?status=draft').set(repA.auth)).body.orders.some((row: any) => row.id === id));
  assert.equal((await client.patch(`/api/products/${product}`).set(admin).send({ active: false })).status, 200);
  const stopped = await client.post(`/api/orders/${id}/send`).set(repA.auth).send({});
  assert.equal(stopped.status, 400);
  assert.equal(stopped.body.code, 'ORDER_LINES');
  assert.equal((await client.patch(`/api/products/${product}`).set(admin).send({ active: true })).status, 200);
  assert.equal((await client.post(`/api/customers/${customer}/assign`).set(admin).send({ repId: repB.id })).status, 200);
  const moved = await client.post(`/api/orders/${id}/send`).set(repA.auth).send({});
  assert.equal(moved.status, 403);
  assert.equal(moved.body.code, 'CUSTOMER_NOT_YOURS');
  assert.equal(store.get('SELECT status FROM orders WHERE id=?', id)?.status, 'draft');
});

test('orders reject malformed pagination and the office can page through its queue', async () => {
  for (const query of ['limit=1.5', 'limit=0', 'limit=Infinity', 'offset=-1', 'status=nope']) {
    const result = await client.get(`/api/orders?${query}`).set(admin);
    assert.equal(result.status, 400, `${query}: ${JSON.stringify(result.body)}`);
  }
  const one = await client.get('/api/orders?status=sent&limit=1&offset=0').set(admin);
  const two = await client.get('/api/orders?status=sent&limit=1&offset=1').set(admin);
  assert.equal(one.status, 200);
  assert.equal(one.body.hasMore, true);
  assert.equal(two.status, 200);
  assert.notEqual(one.body.orders[0].id, two.body.orders[0].id);
  assert.ok(one.body.orders[0].sentAt <= two.body.orders[0].sentAt);
});

test('the deletion impact names orders before removing an engineer', async () => {
  const rep = await makeRep(`مهندس حذف ${randomUUID().slice(0, 8)}`);
  const customer = await bookCustomer(rep.id, `عميل حذف ${randomUUID().slice(0, 8)}`);
  const order = await createOrder(rep, { customerId: customer });
  assert.equal(order.status, 201);
  const impact = await client.get(`/api/reps/${rep.id}/impact`).set(admin);
  assert.equal(impact.body.orders, 1);
  assert.equal(impact.body.pendingOrders, 1);
  const deleted = await client.delete(`/api/reps/${rep.id}`).set(admin).send({ confirm: true });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.removed.orders, 0);
  assert.equal(deleted.body.retained.orders, 1);
  const retained = store.get('SELECT user_id,rep_name_snapshot FROM orders WHERE id=?', order.body.order.id);
  assert.equal(retained?.user_id, null);
  assert.equal(retained?.rep_name_snapshot, rep.name);
  const queue = await client.get('/api/orders?status=sent').set(admin);
  assert.ok(queue.body.orders.some((item:any) => item.id === order.body.order.id && item.repName === rep.name));
});

test('order alert cursor advances once for a new sent order, including replay and draft cases', async () => {
  const cursor = async () => Number((await client.get('/api/overview').set(admin)).body.latestOrderNoticeId);
  const before = await cursor();
  const id = randomUUID();
  const sent = await createOrder(repA, { id, recordedAt: Date.now() - 1000 });
  assert.equal(sent.status, 201);
  const next = await cursor(); assert.ok(next > before);
  assert.equal((await createOrder(repA, { id, recordedAt: Date.now() - 1000 })).body.duplicate, true);
  assert.equal(await cursor(), next, 'a retry is not a new notification');
  const draft = await createOrder(repA, { send: false });
  assert.equal(draft.status, 201); assert.equal(await cursor(), next, 'unsent drafts do not alert the office');
  const send = await client.post(`/api/orders/${draft.body.order.id}/send`).set(repA.auth).send({});
  assert.equal(send.status, 200); const afterDraft = await cursor(); assert.ok(afterDraft > next);
  assert.equal((await client.post(`/api/orders/${draft.body.order.id}/send`).set(repA.auth).send({})).body.duplicate, true);
  assert.equal(await cursor(), afterDraft);
  assert.equal((await client.get('/api/overview').set(repA.auth)).status, 403);
});

test('a failed order notification record rolls back the order and can be retried safely', async () => {
  const id = randomUUID();
  store.db.exec("CREATE TRIGGER fail_order_notice_test BEFORE INSERT ON audit_log WHEN NEW.action='order.notification' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
  try {
    assert.equal((await createOrder(repA, { id })).status, 500);
    assert.equal(store.get('SELECT id FROM orders WHERE id=?', id), undefined);
  } finally { store.db.exec('DROP TRIGGER fail_order_notice_test'); }
  assert.equal((await createOrder(repA, { id })).status, 201);
  assert.equal((await createOrder(repA, { id })).body.duplicate, true);
  assert.equal(Number(store.get("SELECT COUNT(*) AS n FROM audit_log WHERE action='order.notification' AND json_extract(metadata,'$.orderId')=?", id)?.n), 1);
});

test('free-text field recommendation reaches sales unchanged, and only the office selects actual stock', async () => {
  const orderId = randomUUID();
  const recommendation = '٢٠ مبيد حشري فرتاك\nالتسليم الأسبوع الجاي';
  const payload = { id: orderId, customerId: customerA, recommendation, notes: 'اتصل قبل التسليم', lines: [], send: true };
  const first = await client.post('/api/orders').set(repA.auth).send(payload);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.order.recommendation, recommendation);
  assert.deepEqual(first.body.order.lines, []);
  assert.equal(isConfirmedOrderResponse(payload, first.body), true);
  const duplicate = await client.post('/api/orders').set(repA.auth).send({ ...payload, recordedAt: Date.now() });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(isConfirmedOrderResponse(payload, duplicate.body), true);
  assert.equal(isConfirmedOrderResponse({ ...payload, recommendation: 'different' }, duplicate.body), false);
  assert.equal((await client.post('/api/orders').set(repA.auth).send({ ...payload, id: randomUUID(), recommendation: '  ' })).status, 400);
  assert.equal((await client.post('/api/orders').set(repB.auth).send({ ...payload, id: randomUUID() })).status, 403);
  const officeOrders = (await client.get('/api/orders?status=sent').set(admin)).body.orders;
  assert.equal(officeOrders.find((row: any) => row.id === orderId)?.recommendation, recommendation);
  const options = (await client.get('/api/sales/options').set(admin)).body;
  assert.equal(options.orders.find((row: any) => row.id === orderId)?.recommendation, recommendation);
  const warehouse = (await client.post('/api/warehouse/warehouses').set(admin).send({ name: `مخزن تجربة ${randomUUID()}` })).body.warehouse.id;
  const opening = await client.post('/api/warehouse/movements').set(admin).send({ id: randomUUID(), kind: 'opening', productId: urea, toWarehouseId: warehouse, qty: 10 });
  assert.equal(opening.status, 201);
  const sale = { id: randomUUID(), orderId, customerId: customerA, warehouseId: warehouse, paid: 0, lines: [{ productId: urea, qty: 2, price: 5 }] };
  const sold = await client.post('/api/sales').set(admin).send(sale);
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  assert.equal((await client.post('/api/sales').set(admin).send(sale)).body.duplicate, true);
  assert.equal((await client.post('/api/sales').set(admin).send({ ...sale, id: randomUUID() })).status, 409);
  // The office may sell the order before the phone recovers a lost send confirmation.
  // Replaying the original order after the sale must confirm the same order, not re-notify or sell twice.
  const lateRetry = await client.post('/api/orders').set(repA.auth).send(payload);
  assert.equal(lateRetry.status, 200);assert.equal(lateRetry.body.duplicate, true);
  assert.equal(lateRetry.body.order.sold, true);assert.equal(isConfirmedOrderResponse(payload, lateRetry.body), true);
  assert.equal(Number(store.get("SELECT COUNT(*) AS n FROM audit_log WHERE action='order.notification' AND json_extract(metadata,'$.orderId')=?",orderId)?.n), 1);
  const original = (await client.get('/api/orders?limit=100').set(repA.auth)).body.orders.find((row: any) => row.id === orderId);
  assert.equal(original.recommendation, recommendation);
  assert.deepEqual(original.lines, []);
  assert.equal(original.sold, true);
  const repSale = store.get('SELECT rep_id AS repId FROM office_sale_rep_v1 WHERE sale_id=?', sale.id);
  assert.equal(repSale?.repId, repA.id);
  const stock = (await client.get(`/api/warehouse/stock?warehouseId=${warehouse}`).set(admin)).body.stock.find((row: any) => row.id === urea);
  assert.equal(stock.qty, 8);
});

test('new order id retries match the original payload even after a draft edit, and reject conflicting reuse', async () => {
  const id = randomUUID();
  const original = { id, customerId: customerA, send: false, notes: 'المسودة الأصلية', lines: [{ productId: urea, qty: 2 }] };
  assert.equal((await client.post('/api/orders').set(repA.auth).send(original)).status, 201);
  assert.equal((await client.patch(`/api/orders/${id}`).set(repA.auth).send({ notes: 'المسودة المعدلة' })).status, 200);
  const same = await client.post('/api/orders').set(repA.auth).send({ ...original, recordedAt: Date.now() });
  assert.equal(same.status, 200); assert.equal(same.body.duplicate, true);
  const conflict = await client.post('/api/orders').set(repA.auth).send({ ...original, lines: [{ productId: urea, qty: 3 }] });
  assert.equal(conflict.status, 409); assert.equal(conflict.body.code, 'ORDER_REQUEST_CONFLICT');
  assert.equal(Number(store.get('SELECT qty FROM order_lines WHERE order_id=?', id)?.qty), 2);
  // Historical orders cannot reconstruct their original payload after edits.
  store.run('DELETE FROM order_create_requests_v1 WHERE order_id=?', id);
  assert.equal((await client.post('/api/orders').set(repA.auth).send(original)).status, 200);
});

test('order edit cannot overwrite a draft sent between preflight and write lock', async () => {
 const made = await createOrder(repA, { send: false, notes: 'قبل الإرسال' }); assert.equal(made.status,201);
 const id = made.body.order.id; const transaction = store.transaction.bind(store);
 store.transaction = fn => { store.run("UPDATE orders SET status='sent',sent_at=? WHERE id=?", Date.now(), id); transaction(fn); };
 let result; try { result = await client.patch(`/api/orders/${id}`).set(repA.auth).send({notes:'تعديل متأخر',lines:[{productId:dap,qty:2}]}); } finally {store.transaction=transaction;}
 assert.equal(result.status,409); assert.equal(result.body.code,'ORDER_SENT');
 assert.equal(store.get('SELECT notes FROM orders WHERE id=?',id)?.notes,'قبل الإرسال');
 assert.equal(store.get('SELECT product_id FROM order_lines WHERE order_id=?',id)?.product_id,urea);
});

test('sending or creating an order rechecks customer and product under the write lock', async () => {
 const c = await bookCustomer(repA.id, 'عميل سباق الطلب');
 const made = await createOrder(repA, {send:false,customerId:c}); assert.equal(made.status,201);
 const id = made.body.order.id, transaction=store.transaction.bind(store);
 store.transaction=fn=>{store.run('UPDATE customers SET active=0 WHERE id=?',c);transaction(fn);};
 let result; try {result=await client.post(`/api/orders/${id}/send`).set(repA.auth).send({});} finally {store.transaction=transaction;}
 assert.equal(result.status,409); assert.equal(result.body.code,'CUSTOMER_INACTIVE');
 assert.equal(store.get('SELECT status FROM orders WHERE id=?',id)?.status,'draft');
 store.run('UPDATE customers SET active=1 WHERE id=?',c);
 const p=await makeProduct('صنف سباق الطلب', 'وحدة', null), newId=randomUUID();
 store.transaction=fn=>{store.run('UPDATE products SET active=0 WHERE id=?',p);transaction(fn);};
 try {result=await createOrder(repA, {id:newId,customerId:c,lines:[{productId:p,qty:1}]});} finally {store.transaction=transaction;}
 assert.equal(result.status,400); assert.equal(result.body.code,'ORDER_LINES');
 assert.equal(store.get('SELECT id FROM orders WHERE id=?',newId),undefined);
});

test('a failed edit audit rolls back the changed draft', async () => {
 const made=await createOrder(repA,{send:false,notes:'الملاحظات الأصلية'});const id=made.body.order.id;
 store.run("CREATE TRIGGER fail_order_edit BEFORE INSERT ON audit_log WHEN NEW.action='order.edit' BEGIN SELECT RAISE(ABORT,'edit audit failed'); END");
 try {
  const result=await client.patch(`/api/orders/${id}`).set(repA.auth).send({notes:'لا ينبغي حفظها'});
  assert.equal(result.status,500); assert.equal(store.get('SELECT notes FROM orders WHERE id=?',id)?.notes,'الملاحظات الأصلية');
 } finally {store.run('DROP TRIGGER fail_order_edit');}
});

test('five simultaneous sends of the same order create one order and one notice', async () => {
  const id = randomUUID();
  const body = { id, customerId: customerA, recommendation: 'طلبية تزامن', lines: [], send: true };
  const responses = await Promise.all(Array.from({ length: 5 }, () => client.post('/api/orders').set(repA.auth).send(body)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 200, 200, 200, 201]);
  assert.equal(Number(store.get('SELECT COUNT(*) AS n FROM orders WHERE id=?', id)?.n), 1);
  assert.equal(Number(store.get("SELECT COUNT(*) AS n FROM audit_log WHERE action='order.notification' AND json_extract(metadata,'$.orderId')=?", id)?.n), 1);
  assert.ok(responses.every(r => r.body.order.id === id));
});

test('a misleading proxy 4xx after an order commit keeps the original identity and replays once',async()=>{
 const input:OrderInput={id:randomUUID(),customerId:customerA,notes:'حفظ قبل رد وسيط خاطئ',send:true,lines:[{productId:urea,qty:1}]};
 let saved:(OrderInput&{recordedAt:number})|undefined,removed=false;
 const result=await deliverOrderSafely(input,{
  async save(value){saved=value;},
  async send(value){const committed=await client.post('/api/orders').set(repA.auth).send(value);assert.equal(committed.status,201,JSON.stringify(committed.body));throw Object.assign(new Error('proxy rejection'),{status:400});},
  async remove(){removed=true;saved=undefined;},
 });
 assert.deepEqual(result,{status:'queued',reason:'confirmation'});assert.ok(saved);assert.equal(removed,false);
 const replay=await client.post('/api/orders').set(repA.auth).send(saved);assert.equal(replay.status,200,JSON.stringify(replay.body));assert.equal(replay.body.duplicate,true);assert.equal(isConfirmedOrderResponse(saved,replay.body),true);
 assert.equal(Number(store.get('SELECT COUNT(*) AS c FROM orders WHERE id=?',input.id)?.c),1);
});

test('a genuine customer refusal stays saved until ownership is corrected and the same order is retried',async()=>{
 const input:OrderInput={id:randomUUID(),customerId:customerB,notes:'إصلاح صلاحية العميل',send:true,lines:[{productId:urea,qty:1}]};
 let saved:(OrderInput&{recordedAt:number})|undefined,removed=false;
 const result=await deliverOrderSafely(input,{
  async save(value){saved=value;},
  async send(value){const r=await client.post('/api/orders').set(repA.auth).send(value);assert.equal(r.status,403);throw Object.assign(Error(r.body.error),{status:r.status});},
  async remove(){removed=true;saved=undefined;},
 });
 assert.deepEqual(result,{status:'queued',reason:'confirmation'});assert.ok(saved);assert.equal(removed,false);
 assert.equal(store.get('SELECT id FROM orders WHERE id=?',input.id),undefined);
 const assigned=await client.post(`/api/customers/${customerB}/assign`).set(admin).send({repId:repA.id});assert.equal(assigned.status,200,JSON.stringify(assigned.body));
 const retry=await client.post('/api/orders').set(repA.auth).send(saved);
 assert.equal(retry.status,201,JSON.stringify(retry.body));assert.equal(isConfirmedOrderResponse(saved,retry.body),true);
 assert.equal(Number(store.get('SELECT COUNT(*) AS c FROM orders WHERE id=?',input.id)?.c),1);
});

test('seven-day boundary for creation and sending a draft, with idempotent retries',async()=>{
 const realNow=Date.now,now=realNow(),at=now-7*24*3600000;Date.now=()=>now;
 try{
  const tooOld=await createOrder(repA,{recordedAt:at-1});assert.equal(tooOld.status,422);assert.equal(tooOld.body.code,'OFFLINE_ORDER_REJECTED');assert.match(tooOld.body.error,/٧ أيام/);
  const id=randomUUID(),body={id,customerId:customerA,lines:[{productId:urea,qty:1}],notes:'طلب أسبوع',send:true,recordedAt:at};
  const created=await client.post('/api/orders').set(repA.auth).send(body);assert.equal(created.status,201,JSON.stringify(created.body));assert.equal(created.body.order.sentAt,at);assert.equal(created.body.recordedOffline,true);
  const draft=await createOrder(repA,{send:false});assert.equal(draft.status,201,JSON.stringify(draft.body));
  const draftId=draft.body.order.id;
  const old=await client.post(`/api/orders/${draftId}/send`).set(repA.auth).send({recordedAt:at-1});assert.equal(old.status,422);assert.match(old.body.error,/٧ أيام/);
  const sent=await client.post(`/api/orders/${draftId}/send`).set(repA.auth).send({recordedAt:at});assert.equal(sent.status,200,JSON.stringify(sent.body));assert.equal(sent.body.order.sentAt,at);
  Date.now=()=>now+10000;
  const duplicate=await client.post('/api/orders').set(repA.auth).send(body);assert.equal(duplicate.status,200);assert.equal(duplicate.body.duplicate,true);
  const resend=await client.post(`/api/orders/${draftId}/send`).set(repA.auth).send({recordedAt:at});assert.equal(resend.status,200);assert.equal(resend.body.duplicate,true);
 }finally{Date.now=realNow;}
});
