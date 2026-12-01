import assert from 'node:assert/strict';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * The account list is the keys to the product: whoever can set an admin's password is that admin.
 *
 * The review reproduced a full takeover: a sales clerk (`access_scope='full'`) called
 * `PATCH /api/staff/:id` on the owner with a new password, signed in with it, and locked the
 * owner out. The rule is now: the oldest active full-scope account owns the accounts, it alone
 * may create or change them, and even it proves the password it is signed in with.
 */
const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'owner@test.local', adminPassword: 'OwnerPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);

async function token(email: string, password: string) {
  const response = await client.post('/api/auth/login').send({ email, password });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return { Authorization: `Bearer ${response.body.token}` };
}
const owner = await token('owner@test.local', 'OwnerPassword123!');

test('a full-scope clerk cannot take over the owner account', async () => {
  const created = await client.post('/api/staff').set(owner).send({ name: 'موظف مبيعات', email: 'clerk@test.local', password: 'ClerkPassword123!', accessScope: 'full' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const clerk = await token('clerk@test.local', 'ClerkPassword123!');

  // It sees only itself, and is told it does not manage accounts.
  const list = await client.get('/api/staff').set(clerk);
  assert.equal(list.status, 200);
  assert.equal(list.body.canManage, false);
  assert.deepEqual(list.body.staff.map((row: any) => row.email), ['clerk@test.local']);

  const ownerId = (await client.get('/api/staff').set(owner)).body.staff.find((row: any) => row.email === 'owner@test.local').id;
  const stolen = await client.patch(`/api/staff/${ownerId}`).set(clerk).send({ password: 'HackedPassword123!' });
  assert.equal(stolen.status, 403);
  assert.equal(stolen.body.code, 'NOT_OWNER');
  assert.equal((await client.patch(`/api/staff/${ownerId}`).set(clerk).send({ active: false })).status, 403);
  assert.equal((await client.post('/api/staff').set(clerk).send({ name: 'متسلل', email: 'x@test.local', password: 'WhateverPass123!', accessScope: 'warehouse' })).status, 403);

  // The owner still signs in with the password it had before the attempt.
  assert.equal((await client.post('/api/auth/login').send({ email: 'owner@test.local', password: 'OwnerPassword123!' })).status, 200);
  assert.equal((await client.post('/api/auth/login').send({ email: 'owner@test.local', password: 'HackedPassword123!' })).status, 401);
});

test('even the owner proves the current password before replacing one', async () => {
  const ownerId = (await client.get('/api/staff').set(owner)).body.staff.find((row: any) => row.email === 'owner@test.local').id;
  const noProof = await client.patch(`/api/staff/${ownerId}`).set(owner).send({ password: 'AnotherPassword123!' });
  assert.equal(noProof.status, 403);
  assert.equal(noProof.body.code, 'CURRENT_PASSWORD_REQUIRED');
  const withProof = await client.patch(`/api/staff/${ownerId}`).set(owner).send({ password: 'AnotherPassword123!', currentPassword: 'OwnerPassword123!' });
  assert.equal(withProof.status, 200, JSON.stringify(withProof.body));
  assert.equal((await client.post('/api/auth/login').send({ email: 'owner@test.local', password: 'AnotherPassword123!' })).status, 200);
});
