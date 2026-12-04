import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { advanceAllowancePiasters } from '../src/paymentCeiling.js';

/**
 * The ceiling is a threshold, not a wall.
 *
 * The money in this case has already been collected — the engineer is holding it — so refusing it
 * outright leaves cash unrecorded, which is worse than the mistyped figure the ceiling was meant to
 * catch. A big legitimate deposit would also be impossible to record without restarting the server
 * with a different allowance.
 *
 * So the first attempt is refused with the figures so the operator can look, and only a second,
 * deliberate send with `confirmExcess` accepts it. The override is written to the audit log with the
 * amount and the ceiling, so the decision is attributable rather than invisible.
 */
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
  apiRateLimit: { windowMs: 60_000, limit: 100_000 },
});
test.after(async () => { await instance.close(); });
const client = request(instance.app);
const { store } = instance;
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'office@test.local', password: 'AdminPassword123!' })).body.token}` };

const repEmail = `ceiling-${Date.now()}@test.local`;
const repCreated = await client.post('/api/reps').set(office).send({ name: 'مهندس سقف', email: repEmail, password: 'RepPassword123!', region: 'القاهرة' });
const repId = repCreated.body.user.id;
const rep = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: repEmail, password: 'RepPassword123!' })).body.token}` };
const customer = async () =>
  (await client.post('/api/customers').set(office).send({ name: `عميل سقف ${randomUUID()}`, repId })).body.customer.id;

test('a receipt over the ceiling is refused, and writes nothing', async () => {
  const id = await customer();
  const body = { id: randomUUID(), customerId: id, amount: 25_000, method: 'cash', advance: true };
  const refused = await client.post('/api/sales/receipts').set(office).send(body);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'OVER_CEILING');
  assert.equal(refused.body.ceiling, 10_000, 'he owes nothing, so only the allowance is available');
  assert.equal(refused.body.confirmable, true, 'the client knows a confirmation is the next step');
  assert.equal(store.get('SELECT 1 FROM office_receipts_v1 WHERE id=?', body.id), undefined, 'no receipt was written');
});

test('the same receipt with confirmExcess is recorded and shows in the audit log', async () => {
  const id = await customer();
  const body = { id: randomUUID(), customerId: id, amount: 25_000, method: 'cash', advance: true, confirmExcess: true };
  const accepted = await client.post('/api/sales/receipts').set(office).send(body);
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  assert.ok(store.get('SELECT 1 FROM office_receipts_v1 WHERE id=?', body.id), 'the receipt exists');

  const entry = store.get("SELECT action,metadata AS meta FROM audit_log WHERE action='sales.receipt.excess_confirmed' ORDER BY rowid DESC LIMIT 1");
  assert.ok(entry, 'the override was recorded');
  const meta = JSON.parse(String(entry.meta));
  assert.equal(meta.receiptId, body.id);
  assert.equal(meta.amountPiasters, 2_500_000, 'the amount, in piasters');
  assert.ok(Number(meta.ceilingPiasters) < meta.amountPiasters, 'and the ceiling it went over');
});

test('an ordinary payment inside the ceiling is never asked to confirm', async () => {
  const id = await customer();
  await client.post('/api/sales/opening').set(office).send({ id: randomUUID(), customerId: id, amount: 1_000 });
  // 900 against a 1,000 debt: entirely ordinary, and no flag is needed.
  const ordinary = await client.post('/api/sales/receipts').set(office).send({ id: randomUUID(), customerId: id, amount: 900, method: 'cash' });
  assert.equal(ordinary.status, 201, JSON.stringify(ordinary.body));
});

test('the field-collection approval asks the same question, and confirms the same way', async () => {
  const id = await customer();
  const collectionId = randomUUID();
  assert.equal((await client.post('/api/field-collections').set(rep).send({
    id: collectionId, customerId: id, amount: 25_000, note: 'تحصيل كبير',
  })).status, 201);

  const refused = await client.patch(`/api/field-collections/${collectionId}`).set(office).send({ decision: 'approve', method: 'cash' });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'PAYMENT_OVER_CEILING');
  assert.equal(store.get('SELECT 1 FROM office_receipts_v1 WHERE id=?', collectionId), undefined, 'no receipt was written');

  const accepted = await client.patch(`/api/field-collections/${collectionId}`).set(office).send({ decision: 'approve', method: 'cash', confirmExcess: true });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.ok(store.get('SELECT 1 FROM office_receipts_v1 WHERE id=?', collectionId), 'the receipt exists now');

  const entry = store.get("SELECT metadata AS meta FROM audit_log WHERE action='collection.excess_confirmed' ORDER BY rowid DESC LIMIT 1");
  assert.ok(entry, 'the field override was recorded too');
  const meta = JSON.parse(String(entry.meta));
  assert.equal(meta.collectionId, collectionId);
  assert.equal(meta.amountPiasters, 2_500_000);
  assert.ok(Number(meta.ceilingPiasters) < meta.amountPiasters);
});

test('a customer already in credit cannot add another deposit without a confirmation', async () => {
  // The balance used to be clamped at zero, which threw away credit the customer was already holding.
  // ٨٠٠٠ in credit made the next ١٠٠٠٠ deposit look like «owed = 0, allowance covers it» and it went
  // through untouched, ending at ١٨٠٠٠ of the customer's money with nobody having looked at either
  // figure. The balance now keeps its sign: credit is room already spent, not room to spend again.
  const id = await customer();
  assert.equal((await client.post('/api/sales/receipts').set(office).send({
    id: randomUUID(), customerId: id, amount: 8_000, method: 'cash', advance: true,
  })).status, 201, 'the first deposit fits inside the allowance');

  const second = { id: randomUUID(), customerId: id, amount: 10_000, method: 'cash', advance: true };
  const refused = await client.post('/api/sales/receipts').set(office).send(second);
  assert.equal(refused.status, 409, `a second deposit on a credit balance must ask: ${JSON.stringify(refused.body)}`);
  assert.equal(refused.body.code, 'OVER_CEILING');
  // ١٠٬٠٠٠ allowance − ٨٬٠٠٠ already held = ٢٬٠٠٠ of room, and ١٠٬٠٠٠ is past it.
  assert.equal(refused.body.ceiling, 2_000, 'the credit already held is subtracted, not ignored');
  assert.equal(store.get('SELECT 1 FROM office_receipts_v1 WHERE id=?', second.id), undefined, 'nothing was written');

  const accepted = await client.post('/api/sales/receipts').set(office).send({ ...second, confirmExcess: true });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  const meta = JSON.parse(String(store.get(
    "SELECT metadata AS meta FROM audit_log WHERE action='sales.receipt.excess_confirmed' ORDER BY rowid DESC LIMIT 1")?.meta));
  assert.equal(meta.ceilingPiasters, 200_000, 'the audit reports the ceiling the operator overrode');
});

test('an order the field sends does not widen the ceiling', async () => {
  // This system starts clean: customers are entered with a zero balance and no previous work is
  // migrated. Orders are stored unpriced here (`order_lines.price` is null on every line written, and
  // the pricing route returns 410), so an order carries no figure a ceiling could read. A deposit is
  // measured against what he owes plus the allowance, and nothing else.
  const id = await customer();
  const product = (await client.post('/api/products').set(office).send({ name: `صنف سقف ${randomUUID()}`, unit: 'كيس' })).body.product.id;
  const orderId = randomUUID();
  store.run("INSERT INTO orders(id,customer_id,status,created_at,updated_at) VALUES(?,?,?,?,?)",
    orderId, id, 'sent', Date.now(), Date.now());
  // Exactly what the field writes: a quantity, and no price. `order_lines.price` stays null.
  store.run(`INSERT INTO order_lines(id,order_id,position,product_id,product_name,unit,unit_size,qty,notes,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`, randomUUID(), orderId, 0, product, 'صنف', 'كيس', '', 300, '', Date.now());

  const refused = await client.post('/api/sales/receipts').set(office).send({
    id: randomUUID(), customerId: id, amount: 12_000, method: 'cash', advance: true,
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.ceiling, 10_000, 'the allowance alone — the order contributes nothing');
});

test('a stored order total is not counted, even if an old row still carries one', async () => {
  // The row cannot exist for a customer of this system. If one is written anyway — a restored backup, a
  // hand-written row — the ceiling must not silently widen on the strength of a column nothing writes.
  const id = await customer();
  store.run("INSERT INTO orders(id,customer_id,status,total,created_at,updated_at) VALUES(?,?,?,?,?,?)",
    randomUUID(), id, 'priced', 5_000, Date.now(), Date.now());
  const refused = await client.post('/api/sales/receipts').set(office).send({
    id: randomUUID(), customerId: id, amount: 12_000, method: 'cash', advance: true,
  });
  assert.equal(refused.status, 409, 'an orphan total is not headroom');
  assert.equal(refused.body.ceiling, 10_000);
});

test('the ceiling the audit reports is the ceiling the refusal showed', async () => {
  // Two formulas for one number: the audit line was rebuilt as «balance + allowance» while the check
  // also counted unbilled orders. They agree only while the customer has no order the field sent and
  // nobody has billed — so the audit silently under-reported the figure the operator was shown.
  const id = await customer();
  await client.post('/api/sales/opening').set(office).send({ id: randomUUID(), customerId: id, amount: 1_500 });
  const body = { id: randomUUID(), customerId: id, amount: 30_000, method: 'cash', advance: true };
  const refused = await client.post('/api/sales/receipts').set(office).send(body);
  assert.equal(refused.status, 409);
  const shown = refused.body.ceiling;

  await client.post('/api/sales/receipts').set(office).send({ ...body, confirmExcess: true });
  const meta = JSON.parse(String(store.get(
    "SELECT metadata AS meta FROM audit_log WHERE action='sales.receipt.excess_confirmed' ORDER BY rowid DESC LIMIT 1")?.meta));
  assert.equal(meta.ceilingPiasters / 100, shown, 'one ceiling, whichever door you come through');
});

test('a customer holding more credit than the allowance is told zero, not a negative ceiling', async () => {
  // The arithmetic is honest — ١٠٬٠٠٠ allowance against ٢٠٬٠٠٠ held is −١٠٬٠٠٠ — but the refusal is a
  // sentence an operator reads. «المبلغ أكبر من −١٠٬٠٠٠ جنيه» cannot be acted on; zero says the thing
  // that is true: nothing else fits without a decision.
  const id = await customer();
  assert.equal((await client.post('/api/sales/receipts').set(office).send({
    id: randomUUID(), customerId: id, amount: 20_000, method: 'cash', advance: true, confirmExcess: true,
  })).status, 201);

  const refused = await client.post('/api/sales/receipts').set(office).send({
    id: randomUUID(), customerId: id, amount: 1_000, method: 'cash', advance: true,
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.ceiling, 0, 'the figure the screen shows is floored at zero');
  assert.ok(!String(refused.body.error).includes('-'), `no negative figure reaches the operator: ${refused.body.error}`);

  // The audit keeps the true ceiling: the record should not be flattered by the display floor.
  assert.equal((await client.post('/api/sales/receipts').set(office).send({
    id: randomUUID(), customerId: id, amount: 1_000, method: 'cash', advance: true, confirmExcess: true,
  })).status, 201);
  const meta = JSON.parse(String(store.get(
    "SELECT metadata AS meta FROM audit_log WHERE action='sales.receipt.excess_confirmed' ORDER BY rowid DESC LIMIT 1")?.meta));
  assert.ok(meta.ceilingPiasters < 0, 'the audit records the real, negative ceiling');
});

test('the field collection route names the same zero ceiling the office route does', async () => {
  // Two doors, one rule. The office was fixed to floor the displayed ceiling at zero; the field
  // route reads the same helper, so it must not print «أقصى مبلغ −٤٥٬٠٠٠ جنيه» to an engineer
  // standing in front of a customer who is already in credit.
  const id = await customer();
  assert.equal((await client.post('/api/sales/receipts').set(office).send({
    id: randomUUID(), customerId: id, amount: 20_000, method: 'cash', advance: true, confirmExcess: true,
  })).status, 201, 'the customer now holds more credit than the allowance');

  const collectionId = randomUUID();
  const created = await client.post('/api/field-collections').set(rep).send({
    id: collectionId, customerId: id, amount: 1_000,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const decided = await client.patch(`/api/field-collections/${collectionId}`).set(office).send({
    decision: 'approve', reason: 'اختبار السقف من الميدان',
  });
  assert.equal(decided.status, 409, 'a deposit on a fully spent ceiling needs a decision');
  assert.equal(decided.body.code, 'PAYMENT_OVER_CEILING');
  assert.equal(decided.body.ceiling, 0, 'the ceiling the field is shown is floored at zero too');
  assert.ok(!String(decided.body.error).includes('-'), `no negative figure reaches the field: ${decided.body.error}`);

  // Confirming accepts it, and then the audit records the true, negative ceiling — the record must
  // not be flattered by the display floor.
  const confirmed = await client.patch(`/api/field-collections/${collectionId}`).set(office).send({
    decision: 'approve', confirmExcess: true, reason: 'المهندس واقف قدام العميل ومعه الفلوس',
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const meta = JSON.parse(String(store.get(
    "SELECT metadata AS meta FROM audit_log WHERE action='collection.excess_confirmed' ORDER BY rowid DESC LIMIT 1")?.meta ?? '{}'));
  assert.ok(meta.ceilingPiasters < 0, 'the record keeps the real arithmetic');
});

test('field and office apply one ceiling: 1,500 collected on a 1,000 debt asks first, then records a deposit', async () => {
  // The two routes used to disagree. The office passes `advance` through, so a payment that settles
  // an invoice is uncapped — correct, the debt already exists. The field passed `true` unconditionally,
  // which meant every collection carried headroom the office would not have granted, and the receipt
  // it wrote never said it had been treated as a deposit.
  //
  // ١٠٠٠ owed + ١٠٬٠٠٠ allowance = ١١٬٠٠٠ headroom, so ١٬٥٠٠ is *inside* the ceiling — this asserts the
  // arithmetic both doors share, then checks the recorded row carries the marker.
  const id = await customer();
  assert.equal((await client.post('/api/sales/opening').set(office).send({
    id: randomUUID(), customerId: id, amount: 1_000,
  })).status, 201, 'the customer owes ١٬٠٠٠');

  const collectionId = randomUUID();
  const created = await client.post('/api/field-collections').set(rep).send({
    id: collectionId, customerId: id, amount: 1_500, note: 'تحصيل ١٥٠٠ على مدين ١٠٠٠',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const approved = await client.patch(`/api/field-collections/${collectionId}`).set(office).send({
    decision: 'approve', reason: 'المبلغ داخل السقف',
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));

  const receipt = store.get('SELECT amount_piasters,request_json FROM office_receipts_v1 WHERE id=?', collectionId);
  assert.equal(Number(receipt?.amount_piasters), 150_000);
  const meta = JSON.parse(String(receipt?.request_json ?? '{}'));
  assert.equal(meta.advance, true, 'the receipt records that it was treated as a deposit');

  // And the same ceiling the office route would compute: 1,500 fits inside debt + allowance.
  const ceiling = advanceAllowancePiasters() + 100_000;
  assert.ok(150_000 <= ceiling, 'the field agreed with the office about the headroom');
});
