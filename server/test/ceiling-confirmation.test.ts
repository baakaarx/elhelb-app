import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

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
