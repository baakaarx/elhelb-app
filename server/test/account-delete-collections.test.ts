import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/*
 * A store requirement: the app must offer a real, working deletion. The manager's route
 * (`DELETE /api/reps/:id`) handles an engineer who filed collections — it erases the pending ones and
 * refuses the approved ones with a clear message. The self-service route did neither, so it hit the
 * `ON DELETE RESTRICT` on `field_collections_v1.rep_id` and answered 500 for any engineer who had
 * ever filed a collection, approved or not. That is the one account the store will test.
 */
const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'del@test.local', adminPassword: 'AdminPassword123!', retentionDays: 365, loginRateLimit: { windowMs: 60000, limit: 5000 } });
const client = request(instance.app);
test.after(async () => instance.close());
const adminToken = (await client.post('/api/auth/login').send({ email: 'del@test.local', password: 'AdminPassword123!' })).body.token;
const admin = { Authorization: `Bearer ${adminToken}` };

async function makeRep(tag: string) {
  const email = `del-${tag}-${randomUUID().slice(0, 6)}@test.local`;
  const created = await client.post('/api/reps').set(admin).send({ name: `مهندس ${tag}`, email, password: 'RepPassword123!', region: 'الاسكندرية' });
  assert.ok([200,201].includes(created.status), JSON.stringify(created.body));
  const token = (await client.post('/api/auth/login').send({ email, password: 'RepPassword123!' })).body.token;
  return { id: created.body.user.id as string, email, token, auth: { Authorization: `Bearer ${token}` } };
}

async function makeCustomer(name: string, repId: string) {
  // Assigned to the engineer: a collection is filed against his own customer, not the company's.
  const created = await client.post('/api/customers').set(admin).send({ name, phone: '01000000000', governorate: 'الاسكندرية', repId });
  assert.ok([200,201].includes(created.status), JSON.stringify(created.body));
  return created.body.customer.id as string;
}

test('an engineer whose only collections are pending can still delete the account', async () => {
  const rep = await makeRep('pending');
  const customerId = await makeCustomer('عميل تحصيل معلّق', rep.id);
  const filed = await client.post('/api/field-collections').set(rep.auth).send({ id: randomUUID(), customerId, amount: 250.5, note: 'دفعة', receiptImage: null });
    assert.ok([200,201].includes(filed.status), JSON.stringify(filed.body));
  const deleted = await client.delete('/api/me').set(rep.auth).send({ confirm: true, email: rep.email });
  assert.equal(deleted.status, 200, `deletion must not answer 500: ${JSON.stringify(deleted.body)}`);
  assert.equal(instance.store.get('SELECT 1 FROM users WHERE id=?', rep.id), undefined, 'the account is gone');
  assert.equal(instance.store.get('SELECT COUNT(*) AS c FROM field_collections_v1 WHERE rep_id=?', rep.id)?.c, 0, 'the pending request went with it');
});

test('an approved collection is anonymised, not left to refuse the deletion', async () => {
  // Approved collections are the paperwork behind real receipts, so the row cannot be erased — but
  // the store still requires the account to go. The request keeps its money and its receipt and
  // loses the person: the name becomes a placeholder and rep_id points at the anonymised marker.
  const rep = await makeRep('approved');
  const customerId = await makeCustomer('عميل تحصيل معتمد', rep.id);
  const filed = await client.post('/api/field-collections').set(rep.auth).send({ id: randomUUID(), customerId, amount: 900, note: 'تحصيل معتمد', receiptImage: null });
  assert.ok([200,201].includes(filed.status), JSON.stringify(filed.body));
  const decided = await client.patch(`/api/field-collections/${filed.body.requestId}`).set(admin).send({ decision: 'approve', method: 'cash' });
  assert.ok([200,201].includes(decided.status), JSON.stringify(decided.body));
  const deleted = await client.delete('/api/me').set(rep.auth).send({ confirm: true, email: rep.email });
  assert.equal(deleted.status, 200, `deletion must succeed, not 500 or 409: ${JSON.stringify(deleted.body)}`);
  assert.equal(instance.store.get('SELECT 1 FROM users WHERE id=?', rep.id), undefined, 'the account is gone');
  const row = instance.store.get('SELECT * FROM field_collections_v1 WHERE id=?', filed.body.requestId);
  assert.ok(row, 'the approved paperwork survives');
  assert.notEqual(row!.rep_id, rep.id, 'it no longer points at a person');
  assert.notEqual(row!.rep_name, `مهندس approved`, 'the name is not kept');
  assert.equal(Number(row!.amount_piasters), 90000, 'the money is untouched');
});
