import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * The money the field types is the money the office approves — so it meets the office's rule.
 *
 * A collection request is filed by the engineer with an amount he types, and approving it wrote a
 * plain office receipt. The office's own receipt route refuses to credit a customer far above what he
 * owes, which is what stops a mistyped «٥٠٠٠» on a «٥٠» order from becoming a credit balance. The
 * approval path had no such check at all, so the same mistake made through the field — where nobody
 * sees the customer's statement — was accepted, and a zero-debt customer came out in credit.
 *
 * Both callers now share `assertPaymentAllowed`. The ceiling is what he owes, plus his unbilled
 * orders, plus the deposit allowance (ADVANCE_ALLOWANCE_PIASTERS, 10,000 by default).
 */
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
  apiRateLimit: { windowMs: 60_000, limit: 100_000 },
});
test.after(async () => instance.close());
const client = request(instance.app);
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'office@test.local', password: 'AdminPassword123!' })).body.token}` };

const repEmail = `collect-${Date.now()}@test.local`;
const repCreated = await client.post('/api/reps').set(office).send({
  name: 'مهندس تحصيل', email: repEmail, password: 'RepPassword123!', region: 'القاهرة',
});
assert.equal(repCreated.status, 201, JSON.stringify(repCreated.body));
const rep = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: repEmail, password: 'RepPassword123!' })).body.token}` };
const repId = repCreated.body.user.id;

/** A customer with no debt at all: the case that used to become a credit balance. */
// The office decides who serves whom, so a rep may only file against his own customer.
const noDebt = (await client.post('/api/customers').set(office).send({ name: `عميل بلا مديونية ${Date.now()}`, repId })).body.customer.id;

/** What the customer owes, in pounds — the statement's own unit. */
const balanceOf = async (customerId: string) =>
  Number((await client.get(`/api/sales/statement/${customerId}`).set(office)).body.balance ?? 0);

test('approving a collection far above what he owes is refused, and says the ceiling', async () => {
  assert.equal(await balanceOf(noDebt), 0, 'the customer owes nothing to begin with');
  const id = randomUUID();
  const filed = await client.post('/api/field-collections').set(rep).send({
    id, customerId: noDebt, amount: 25_000, note: 'تحصيل كبير', // 25,000 pounds
  });
  assert.equal(filed.status, 201, JSON.stringify(filed.body));

  const approved = await client.patch(`/api/field-collections/${id}`).set(office).send({ decision: 'approve', method: 'cash' });
  assert.equal(approved.status, 409, JSON.stringify(approved.body));
  assert.equal(approved.body.code, 'PAYMENT_OVER_CEILING');
  assert.equal(approved.body.ceiling, 10_000, 'he owes nothing, so only the deposit allowance is available');
  assert.equal(await balanceOf(noDebt), 0, 'no credit balance was created');
});

test('an amount within the ceiling is approved, and it settles the debt like any receipt', async () => {
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل عليه ${Date.now()}`, repId })).body.customer.id;
  // Open a debt of 1,000 pounds, so there is something to collect.
  await client.post('/api/sales/opening').set(office).send({ id: randomUUID(), customerId: customer, amount: 1_000 });
  assert.equal(await balanceOf(customer), 1_000, 'a thousand pounds');

  const id = randomUUID();
  assert.equal((await client.post('/api/field-collections').set(rep).send({
    id, customerId: customer, amount: 900, note: 'تحصيل',
  })).status, 201);

  const approved = await client.patch(`/api/field-collections/${id}`).set(office).send({ decision: 'approve', method: 'cash' });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(await balanceOf(customer), 100, 'the receipt settled it: 100 pounds left');
});

test('the ceiling is a setting, not a constant', async () => {
  // Set and restored around this one test, because it is process-wide: leaving it set would change
  // the ceiling every test that runs after this file.
  const original = process.env.ADVANCE_ALLOWANCE_PIASTERS;
  process.env.ADVANCE_ALLOWANCE_PIASTERS = '1000000';
  test.after(() => { if (original === undefined) delete process.env.ADVANCE_ALLOWANCE_PIASTERS; else process.env.ADVANCE_ALLOWANCE_PIASTERS = original; });
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل سقف متغير ${Date.now()}`, repId })).body.customer.id;
  const id = randomUUID();
  assert.equal((await client.post('/api/field-collections').set(rep).send({
    id, customerId: customer, amount: 30_000, note: 'عربون كبير',
  })).status, 201);
  // Raise the allowance the way an operator would, and the same request now fits.
  process.env.ADVANCE_ALLOWANCE_PIASTERS = '5000000';
  try {
    const approved = await client.patch(`/api/field-collections/${id}`).set(office).send({ decision: 'approve', method: 'cash' });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
  } finally {
    if (original === undefined) delete process.env.ADVANCE_ALLOWANCE_PIASTERS;
    else process.env.ADVANCE_ALLOWANCE_PIASTERS = original;
  }
});
