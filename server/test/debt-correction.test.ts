import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * The old balance was written once and could never be changed: a mistyped digit meant editing the
 * database by hand while every running total quietly disagreed with the paper. A correction is a
 * signed change (the typo `5000` for `500` is `-450000` piasters), never an overwrite, so the
 * history stays the proof and the running balance moves with it.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'debt@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const auth = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'debt@test.local', password: 'AdminPassword123!' })).body.token}` };
const customer = (await client.post('/api/customers').set(auth).send({ name: 'عميل مديونية قديمة' })).body.customer.id;
await client.post('/api/sales/opening').set(auth).send({ id: randomUUID(), customerId: customer, amount: 5000 });

test('a mistyped old balance is corrected, and every total follows it', async () => {
  const form = (await client.get(`/api/sales/corrections/opening/${customer}`).set(auth)).body;
  assert.equal(form.record.amount, 500000, 'the stored opening is 5000 pounds in piasters');
  assert.equal(form.revision, 0);

  const fixed = await client.post(`/api/sales/corrections/opening/${customer}`).set(auth)
    .send({ id: randomUUID(), reason: 'الرقم اتكتب زيادة صفر', balancePiasters: form.balancePiasters, revision: form.revision, amountPiasters: -450000 });
  assert.equal(fixed.status, 201, JSON.stringify(fixed.body));

  const after = (await client.get(`/api/sales/corrections/opening/${customer}`).set(auth)).body;
  assert.equal(after.currentAmount, 50000, 'the old balance is now 500 pounds');
  assert.equal(after.events.length, 1, 'the original row is kept as history');

  // The statement and the overview read the same seven terms, so both must show 500.
  assert.equal((await client.get(`/api/sales/statement/${customer}`).set(auth)).body.balance, 500);
  assert.equal((await client.get('/api/sales/overview').set(auth)).body.due, 500);
});

test('a stale screen, a negative balance and a repeated id are all refused safely', async () => {
  const stale = { balancePiasters: 50000, revision: 0 };
  const old = await client.post(`/api/sales/corrections/opening/${customer}`).set(auth)
    .send({ id: randomUUID(), reason: 'محاولة من شاشة قديمة', ...stale, amountPiasters: -10000 });
  assert.equal(old.status, 409);
  assert.equal(old.body.code, 'STALE');

  const current = (await client.get(`/api/sales/corrections/opening/${customer}`).set(auth)).body;
  const tooMuch = await client.post(`/api/sales/corrections/opening/${customer}`).set(auth)
    .send({ id: randomUUID(), reason: 'تخفيض أكبر من المديونية', balancePiasters: current.balancePiasters, revision: current.revision, amountPiasters: -60000 });
  assert.equal(tooMuch.status, 409);
  assert.equal(tooMuch.body.code, 'QUANTITY');

  const raise = { id: randomUUID(), reason: 'زيادة معقولة', balancePiasters: current.balancePiasters, revision: current.revision, amountPiasters: 20000 };
  assert.equal((await client.post(`/api/sales/corrections/opening/${customer}`).set(auth).send(raise)).status, 201);
  const replay = await client.post(`/api/sales/corrections/opening/${customer}`).set(auth).send(raise);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  assert.equal((await client.get(`/api/sales/statement/${customer}`).set(auth)).body.balance, 700);
});
