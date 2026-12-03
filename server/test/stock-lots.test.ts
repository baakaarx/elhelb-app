import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';

/**
 * «رقم التشغيلة والصلاحية».
 *
 * Three things must be true, and they pull against each other:
 *   - the feature is additive: an item nobody recorded a batch for keeps selling exactly as before;
 *   - when batches do exist, a sale consumes them oldest-expiry-first and records what it took, so a
 *     recall can answer «من أي تشغيلة؟»;
 *   - a sale that would only be covered by guessing is refused instead of guessed.
 */
// The busy-catalogue test deliberately writes hundreds of lots; the production rate limit is 600 a
// minute per identity, which a single-process test would otherwise trip. The limit itself is covered
// by its own test in api.test.ts, so raising it here removes noise without hiding anything.
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
  apiRateLimit: { windowMs: 60_000, limit: 100_000 },
});
test.after(async () => instance.close());
const client = request(instance.app);
const login = async (email: string, password: string) => ({ Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email, password })).body.token}` });
const office = await login('office@test.local', 'AdminPassword123!');

const warehouse = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن تشغيلات ${Date.now()}` })).body.warehouse.id;
const item = async (name: string) => (await client.post('/api/warehouse/products').set(office).send({ name: `${name} ${Date.now()}${Math.random()}`, category: 'pesticide', unit: 'عبوة' })).body.product.id;
const open = async (productId: string, qty: number) =>
  client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId, toWarehouseId: warehouse, qty });

const day = (offset: number) => {
  const date = new Date(Date.now() + offset * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(date);
};
const receive = (productId: string, batch: string, expiresOn: string | null, qty: number) =>
  client.post('/api/stock/lots').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId, batch, expiresOn, qty });

test('a delivery records the batch, the date and the goods, and increases the stock once', async () => {
  const product = await item('مبيد متعدد التشغيلات');
  await open(product, 5);
  const before = (await client.get(`/api/warehouse/stock?warehouseId=${warehouse}`).set(office)).body.stock.find((x: any) => x.id === product).qty;
  const lot = await receive(product, 'B-2026-01', day(180), 10);
  assert.equal(lot.status, 201, JSON.stringify(lot.body));
  assert.equal(lot.body.lot.batch, 'B-2026-01');
  assert.equal(lot.body.lot.expiresOn, day(180));
  assert.equal(lot.body.lot.qty, 10);
  assert.equal(lot.body.lot.daysLeft, 180);
  const after = (await client.get(`/api/warehouse/stock?warehouseId=${warehouse}`).set(office)).body.stock.find((x: any) => x.id === product).qty;
  assert.equal(after, before + 10);
});

test('a delivery of an item with no balance is refused, and the damaged warehouse takes none', async () => {
  const product = await item('صنف بلا رصيد تشغيلة');
  const refused = await receive(product, 'X-1', day(30), 4);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'STOCK_NOT_INITIALIZED');

  // The store allows exactly one damaged warehouse; reuse whichever one is installed.
  const existing = instance.store.get('SELECT warehouse_id AS id FROM damaged_warehouse_v1') as { id: string } | undefined;
  const damagedWarehouse = existing?.id ?? (await client.post('/api/warehouse/warehouses').set(office).send({ name: `تالف تشغيلات ${Date.now()}` })).body.warehouse.id;
  if (!existing) instance.store.run('INSERT INTO damaged_warehouse_v1(singleton,warehouse_id) VALUES(1,?)', damagedWarehouse);
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: damagedWarehouse, qty: 1 });
  const damaged = await client.post('/api/stock/lots').set(office).send({ id: randomUUID(), warehouseId: damagedWarehouse, productId: product, batch: 'D-1', expiresOn: null, qty: 1 });
  assert.equal(damaged.status, 409);
  assert.equal(damaged.body.code, 'DAMAGED_READ_ONLY');
});

test('a delivery replay is the same delivery; a different one under the same id is a conflict', async () => {
  const product = await item('صنف تكرار تشغيلة');
  await open(product, 1);
  const id = randomUUID();
  const body = { id, warehouseId: warehouse, productId: product, batch: 'R-1', expiresOn: day(60), qty: 3 };
  assert.equal((await client.post('/api/stock/lots').set(office).send(body)).status, 201);
  const replay = await client.post('/api/stock/lots').set(office).send(body);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  const lots = (await client.get(`/api/stock/lots?productId=${product}&warehouseId=${warehouse}`).set(office)).body.lots;
  assert.equal(lots.length, 1);
  assert.equal(lots[0].qty, 3, 'the replay added no stock');
  const conflict = await client.post('/api/stock/lots').set(office).send({ ...body, batch: 'R-2' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'REQUEST_CONFLICT');
});

test('an expired batch is refused at the till, not quietly sold', async () => {
  // The review asked for exactly this: the expiry date must mean something at the moment of sale.
  const product = await item('صنف منتهي للبيع');
  await open(product, 1);
  await receive(product, 'PAST', day(-3), 5);
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل منتهي ${Date.now()}` })).body.customer.id;
  const sale = await client.post('/api/sales').set(office).send({
    id: randomUUID(), customerId: customer, warehouseId: warehouse, paid: 0,
    lines: [{ productId: product, qty: 1, price: 10 }],
  });
  assert.equal(sale.status, 409);
  assert.equal(sale.body.code, 'LOT_EXPIRED');
  // Nothing was deducted: the refused sale is not a stock movement.
  const lots = (await client.get(`/api/stock/lots?productId=${product}&warehouseId=${warehouse}`).set(office)).body.lots;
  assert.equal(lots[0].qty, 5);
});

test('a later batch is still sellable when an earlier one has expired', async () => {
  const product = await item('صنف مختلط الصلاحية');
  await open(product, 1);
  await receive(product, 'PAST', day(-3), 2);
  await receive(product, 'GOOD', day(90), 4);
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل مختلط ${Date.now()}` })).body.customer.id;
  const sale = await client.post('/api/sales').set(office).send({
    id: randomUUID(), customerId: customer, warehouseId: warehouse, paid: 0,
    lines: [{ productId: product, qty: 2, price: 10 }],
  });
  // The expired two are on the shelf and would be taken first, so this line is refused…
  assert.equal(sale.body.code, 'LOT_EXPIRED');
  // …but the four good units can be sold once the expired ones are written off, which is the
  // stocktake form's job, not the till's.
  const stocktake = await client.post('/api/stock/counts').set(office).send({
    id: randomUUID(), warehouseId: warehouse, productId: product, countedQty: 4, reason: 'سحب منتهي الصلاحية',
  });
  assert.equal(stocktake.status, 201, JSON.stringify(stocktake.body));
  const after = await client.post('/api/sales').set(office).send({
    id: randomUUID(), customerId: customer, warehouseId: warehouse, paid: 0,
    lines: [{ productId: product, qty: 2, price: 10 }],
  });
  assert.equal(after.status, 201, JSON.stringify(after.body));
});

test('a sale takes from the earliest expiry first and the lot reports what is left', async () => {
  const product = await item('صنف صرف تشغيلات');
  await open(product, 1);
  await receive(product, 'NEAR', day(10), 4);
  await receive(product, 'FAR', day(300), 10);
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل تشغيلة ${Date.now()}` })).body.customer.id;

  const sale = await client.post('/api/sales').set(office).send({
    id: randomUUID(), customerId: customer, warehouseId: warehouse, paid: 0,
    lines: [{ productId: product, qty: 6, price: 100 }],
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));

  const lots = (await client.get(`/api/stock/lots?productId=${product}&warehouseId=${warehouse}`).set(office)).body.lots;
  const near = lots.find((l: any) => l.batch === 'NEAR');
  const far = lots.find((l: any) => l.batch === 'FAR');
  assert.equal(near.qty, 0, 'the early batch went first');
  assert.equal(far.qty, 8, 'the rest came from the later batch');

  // The takes are recorded against the invoice, which is what makes a recall answerable.
  const takes = instance.store.all('SELECT lot_id AS lotId,milli_qty AS q FROM stock_lot_takes_v1 WHERE sale_id=? ORDER BY q DESC', sale.body.requestId);
  assert.equal(takes.length, 2, 'one take per batch used');
  assert.equal(Number(takes[0].q), 4000, 'the whole NEAR batch, 4 units');
  assert.equal(Number(takes[1].q), 2000, 'and 2 units from FAR');
});

test('a sale larger than the recorded batches is refused, not assigned to a guess', async () => {
  const product = await item('صنف نقص تشغيلة');
  await open(product, 1);
  await receive(product, 'ONLY', day(90), 2);
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل نقص ${Date.now()}` })).body.customer.id;
  const sale = await client.post('/api/sales').set(office).send({
    id: randomUUID(), customerId: customer, warehouseId: warehouse, paid: 0,
    lines: [{ productId: product, qty: 3, price: 50 }],
  });
  assert.equal(sale.status, 409);
  assert.equal(sale.body.code, 'LOT_SHORT');
  // Nothing moved: the whole invoice was rolled back, stock included.
  const left = (await client.get(`/api/stock/lots?productId=${product}&warehouseId=${warehouse}`).set(office)).body.lots;
  assert.equal(left[0].qty, 2);
});

test('an item with no recorded batches still sells, exactly as before this feature', async () => {
  const product = await item('صنف بدون تشغيلات');
  await open(product, 10);
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل بدون ${Date.now()}` })).body.customer.id;
  const sale = await client.post('/api/sales').set(office).send({
    id: randomUUID(), customerId: customer, warehouseId: warehouse, paid: 0,
    lines: [{ productId: product, qty: 4, price: 25 }],
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.body));
  const qty = (await client.get(`/api/warehouse/stock?warehouseId=${warehouse}`).set(office)).body.stock.find((x: any) => x.id === product).qty;
  assert.equal(qty, 6);
});

test('expiring lists what is already past its date apart from what is close', async () => {
  const product = await item('صنف صلاحية قريبة');
  await open(product, 1);
  await receive(product, 'GONE', day(-5), 3);
  await receive(product, 'SOON', day(7), 2);
  await receive(product, 'LATER', day(200), 1);
  const result = (await client.get('/api/stock/expiring?days=30').set(office)).body;
  const gone = result.expired.find((l: any) => l.batch === 'GONE');
  const soon = result.soon.find((l: any) => l.batch === 'SOON');
  assert.equal(gone.daysLeft, -5);
  assert.equal(soon.daysLeft, 7);
  assert.equal(result.soon.some((l: any) => l.batch === 'LATER'), false, 'a distant date is not an alert');
  assert.equal(result.today, day(0), "the office's own calendar day, not the server's midnight");
});

test('a lot with no expiry date is not treated as expiring, and a bad date is refused', async () => {
  const product = await item('صنف بلا صلاحية');
  await open(product, 1);
  const lot = await receive(product, 'NO-DATE', null, 5);
  assert.equal(lot.status, 201);
  assert.equal(lot.body.lot.expiresOn, null);
  assert.equal(lot.body.lot.daysLeft, null);
  const expiring = (await client.get('/api/stock/expiring').set(office)).body;
  assert.equal([...expiring.expired, ...expiring.soon].some((l: any) => l.batch === 'NO-DATE'), false);
  const bad = await client.post('/api/stock/lots').set(office).send({ id: randomUUID(), warehouseId: warehouse, productId: product, batch: 'BAD', expiresOn: '30-02-2026', qty: 1 });
  assert.equal(bad.status, 400);
});

test('an empty lot leaves the shelf list but stays in history', async () => {
  const product = await item('صنف تشغيلة فاضية');
  await open(product, 1);
  await receive(product, 'USED-UP', day(20), 2);
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل فاضي ${Date.now()}` })).body.customer.id;
  await client.post('/api/sales').set(office).send({ id: randomUUID(), customerId: customer, warehouseId: warehouse, paid: 0, lines: [{ productId: product, qty: 2, price: 10 }] });
  const onShelf = (await client.get(`/api/stock/lots?productId=${product}&warehouseId=${warehouse}&hasLeft=1`).set(office)).body.lots;
  assert.equal(onShelf.length, 0);
  const history = (await client.get(`/api/stock/lots?productId=${product}&warehouseId=${warehouse}`).set(office)).body.lots;
  assert.equal(history.length, 1, 'the lot is history once empty');
  assert.equal(history[0].qty, 0);
});

test('a busy catalogue does not push an urgent lot out of the alert list', async () => {
  // The alert used to select 500 rows and filter afterwards, so a store with many far-future lots
  // could lose the very batch that expires tomorrow. Filter first, then limit.
  const product = await item('صنف زحمة تشغيلات');
  await open(product, 1);
  await receive(product, 'URGENT', day(1), 2);
  for (let index = 0; index < 505; index += 1) await receive(product, `FAR-${index}`, day(300), 1);
  const result = (await client.get('/api/stock/expiring?days=30').set(office)).body;
  assert.equal(result.soon.some((lot: any) => lot.batch === 'URGENT'), true, 'the urgent batch survives a busy catalogue');
  assert.equal(result.soon.some((lot: any) => String(lot.batch).startsWith('FAR-')), false);
});

test('the alert list can be scoped to one warehouse', async () => {
  // An office with many shelves needs the lots in front of it, not five hundred across the company.
  const product = await item('صنف نطاق تنبيه');
  const other = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن تاني ${Date.now()}` })).body.warehouse.id;
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: other, qty: 1 });
  await open(product, 1);
  await receive(product, 'HERE', day(5), 3);
  await client.post('/api/stock/lots').set(office).send({ id: randomUUID(), warehouseId: other, productId: product, batch: 'THERE', expiresOn: day(5), qty: 3 });
  const scoped = (await client.get(`/api/stock/expiring?days=30&warehouseId=${warehouse}`).set(office)).body;
  assert.equal(scoped.soon.some((lot: any) => lot.batch === 'HERE'), true);
  assert.equal(scoped.soon.some((lot: any) => lot.batch === 'THERE'), false);
  const all = (await client.get('/api/stock/expiring?days=30').set(office)).body;
  assert.equal(all.soon.some((lot: any) => lot.batch === 'THERE'), true, 'unscoped still covers every warehouse');
});

test('a returned batch goes back into the batch it came from, not another one', async () => {
  // The review's point: returning goods to a different batch inflates one lot and starves another,
  // and a recall of the lot that really held them would show it as empty.
  const product = await item('صنف مرتجع تشغيلة');
  await open(product, 1);
  await receive(product, 'NEAR', day(20), 3);
  await receive(product, 'FAR', day(300), 10);
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل مرتجع ${Date.now()}` })).body.customer.id;
  const saleId = randomUUID();
  assert.equal((await client.post('/api/sales').set(office).send({
    id: saleId, customerId: customer, warehouseId: warehouse, paid: 0,
    lines: [{ productId: product, qty: 3, price: 100 }],
  })).status, 201);
  // The three came out of NEAR, which is now empty.
  let lots = (await client.get(`/api/stock/lots?productId=${product}&warehouseId=${warehouse}`).set(office)).body.lots;
  assert.equal(lots.find((l: any) => l.batch === 'NEAR').qty, 0);

  // The correction screen's own detail route: this is what the office form reads.
  const detail = (await client.get(`/api/sales/corrections/sale/${saleId}`).set(office)).body;
  const line = detail.lines[0];
  const correction = await client.post(`/api/sales/corrections/sale/${saleId}`).set(office).send({
    id: randomUUID(), reason: 'العميل رجّع عبوة سليمة', balancePiasters: detail.balancePiasters, revision: detail.revision,
    lines: [{ lineId: line.id, correctedMilli: 2000, returnedMilli: 1000, stockKind: 'returned' }],
    cash: null,
  });
  assert.equal(correction.status, 201, JSON.stringify(correction.body));
  lots = (await client.get(`/api/stock/lots?productId=${product}&warehouseId=${warehouse}`).set(office)).body.lots;
  assert.equal(lots.find((l: any) => l.batch === 'NEAR').qty, 1, 'the unit returned to NEAR');
  assert.equal(lots.find((l: any) => l.batch === 'FAR').qty, 10, 'and FAR is untouched');
});

test('a transfer carries the batch and the date to the destination shelf', async () => {
  const product = await item('صنف تحويل تشغيلة');
  const destination = (await client.post('/api/warehouse/warehouses').set(office).send({ name: `مخزن تحويل ${Date.now()}` })).body.warehouse.id;
  await open(product, 1);
  await client.post('/api/warehouse/movements').set(office).send({ id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: destination, qty: 0.001 });
  await receive(product, 'MOVE-ME', day(45), 6);
  const moved = await client.post('/api/warehouse/movements').set(office).send({
    id: randomUUID(), kind: 'transfer', productId: product, fromWarehouseId: warehouse, toWarehouseId: destination, qty: 4,
  });
  assert.equal(moved.status, 201, JSON.stringify(moved.body));
  const here = (await client.get(`/api/stock/lots?productId=${product}&warehouseId=${warehouse}`).set(office)).body.lots;
  const there = (await client.get(`/api/stock/lots?productId=${product}&warehouseId=${destination}`).set(office)).body.lots;
  assert.equal(here.find((l: any) => l.batch === 'MOVE-ME').qty, 2, 'the source keeps two');
  assert.equal(there.find((l: any) => l.batch === 'MOVE-ME').qty, 4, 'the destination has four, same batch');
  assert.equal(there.find((l: any) => l.batch === 'MOVE-ME').expiresOn, day(45), 'and the same expiry date');
});

test('the batches are the office\'s business, not the field engineer\'s', async () => {
  // A rep may sell from a shelf; they may not decide what a delivery's batch number or expiry is,
  // and they may not browse the company's expiry exposure.
  const repEmail = `rep-lots-${Date.now()}@test.local`;
  instance.store.run('INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES (?,?,?,?,?,?)',
    randomUUID(), 'مهندس تشغيلات', repEmail, hashPassword('RepPassword123!'), 'rep', Date.now());
  const asRep = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: repEmail, password: 'RepPassword123!' })).body.token}` };
  assert.ok(asRep.Authorization.length > 20, 'the rep logged in');
  const product = await item('صنف صلاحية مهندس');
  await open(product, 1);
  const receive = await client.post('/api/stock/lots').set(asRep).send({ id: randomUUID(), warehouseId: warehouse, productId: product, batch: 'NOPE', expiresOn: day(10), qty: 1 });
  assert.equal(receive.status, 403);
  assert.equal((await client.get('/api/stock/lots').set(asRep)).status, 403);
  assert.equal((await client.get('/api/stock/expiring').set(asRep)).status, 403);
});

test('an advance cannot exceed what the customer could be paying for', async () => {
  // A mistyped advance used to be accepted up to a billion pounds, and surfaced only as a credit on a
  // statement months later. It now answers with a ceiling — a threshold, not a wall: the same request
  // sent again with `confirmExcess` is accepted, and that second send is what the audit log records.
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل عربون ${Date.now()}` })).body.customer.id;
  const product = await item('صنف عربون');
  await open(product, 5);

  // A deposit before any order is normal, so a modest one passes; a mistyped one does not.
  const nothing = await client.post('/api/sales/receipts').set(office).send({ id: randomUUID(), customerId: customer, amount: 50_000, advance: true });
  assert.equal(nothing.status, 409);
  assert.equal(nothing.body.code, 'OVER_CEILING');
  assert.equal(nothing.body.confirmable, true, 'the client is told a confirmation is the next step');

  // What he owes is the other half of the ceiling: an opening balance of 200 is a real reason to
  // pay 200 in advance.
  const opening = await client.post('/api/sales/opening').set(office).send({ id: randomUUID(), customerId: customer, amount: 200 });
  assert.equal(opening.status, 201, JSON.stringify(opening.body));
  const statement = (await client.get(`/api/sales/statement/${customer}`).set(office)).body;
  assert.equal(statement.due, 200);

  // 200 owed + the standing allowance; a figure above that is a typo.
  const tooBig = await client.post('/api/sales/receipts').set(office).send({ id: randomUUID(), customerId: customer, amount: 20_000, advance: true });
  assert.equal(tooBig.status, 409);
  assert.equal(tooBig.body.code, 'OVER_CEILING');
  // The refusal names the ceiling, so the person who fat-fingered a figure sees what was expected.
  assert.equal(tooBig.body.ceiling, 10_200, 'the ceiling the amount was measured against');

  const fits = await client.post('/api/sales/receipts').set(office).send({ id: randomUUID(), customerId: customer, amount: 200, advance: true });
  assert.equal(fits.status, 201, JSON.stringify(fits.body));
  assert.equal((await client.get(`/api/sales/statement/${customer}`).set(office)).body.due, 0);
  // An advance on top of a cleared balance is now over the ceiling too: he owes nothing more.
  const again = await client.post('/api/sales/receipts').set(office).send({ id: randomUUID(), customerId: customer, amount: 11_000, advance: true });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'OVER_CEILING');
});
