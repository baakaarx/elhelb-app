import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * A literal path that sits below a parameterised one is dead code, silently.
 *
 * Express matches in declaration order, so `/corrections/opening/:customerId` claimed
 * `/corrections/opening/settle-rejection` first and answered it with its own schema. The
 * settle-rejection route below it never ran: its `cancelled_debt_corrections_v1` table stayed empty
 * for every call, and the fence it was written to provide did not exist on that path.
 *
 * The fence itself did exist — on `/opening/settle-rejection`, which is why nothing looked broken.
 * These tests pin the two things apart: the literal route must be the one that answers, and it must
 * leave the row that cancels a late correction.
 */
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
  loginRateLimit: { windowMs: 60_000, limit: 5_000 }, loginAccountLimit: 5_000,
});
test.after(async () => instance.close());
const client = request(instance.app);
const { store } = instance;
const token = (await client.post('/api/auth/login').send({ email: 'office@test.local', password: 'AdminPassword123!' })).body.token;
const auth = { Authorization: `Bearer ${token}` };

test('the literal settle-rejection route answers, not the parameterised one above it', async () => {
  const id = randomUUID();
  const answer = await client.post('/api/sales/corrections/opening/settle-rejection').set(auth).send({ id });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.state, 'cancelled');

  // The proof that it was this route and not the generic one: only this one writes the fence row.
  // The generic route never touches `cancelled_debt_corrections_v1`.
  assert.ok(store.get('SELECT 1 FROM cancelled_debt_corrections_v1 WHERE id=?', id),
    'the cancellation was recorded where a late correction will look for it');
});

test('a correction arriving after the cancellation is refused', async () => {
  const customer = (await client.post('/api/customers').set(auth).send({ name: `عميل ${randomUUID()}` })).body.customer;
  const id = randomUUID();
  const settle = await client.post('/api/sales/corrections/opening/settle-rejection').set(auth).send({ id });
  assert.equal(settle.status, 200);

  // Exactly the payload the correction route wants, arriving late.
  const late = await client.post(`/api/sales/corrections/opening/${customer.id}`).set(auth).send({
    id, reason: 'تصحيح متأخر', balancePiasters: 0, revision: 0, amountPiasters: 100,
  });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'REQUEST_CANCELLED');
  assert.equal(store.get('SELECT 1 FROM office_debt_corrections_v1 WHERE id=?', id), undefined, 'nothing was written');
});

test('settling twice is the same answer, not an error', async () => {
  const id = randomUUID();
  const first = await client.post('/api/sales/corrections/opening/settle-rejection').set(auth).send({ id });
  const again = await client.post('/api/sales/corrections/opening/settle-rejection').set(auth).send({ id });
  assert.deepEqual(again.body, first.body);
});
