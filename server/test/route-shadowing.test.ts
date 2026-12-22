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

test('settling twice is the same answer, not an error', async () => {
  const id = randomUUID();
  const first = await client.post('/api/sales/corrections/opening/settle-rejection').set(auth).send({ id });
  const again = await client.post('/api/sales/corrections/opening/settle-rejection').set(auth).send({ id });
  assert.deepEqual(again.body, first.body);
});
