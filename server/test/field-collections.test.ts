import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * «الفلوس اللي المهندس قبضها في الميدان».
 *
 * The whole point is that a pending request moves **nothing**: the customer's balance is exactly
 * what it was until an office user confirms. Confirming then writes one ordinary office receipt
 * under the request's own id, so every statement, export and correction sees an everyday payment
 * and a double approval cannot happen.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [] });
test.after(async () => instance.close());
const client = request(instance.app);
const login = async (email: string, password: string) => ({ Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email, password })).body.token}` });
const office = await login('office@test.local', 'AdminPassword123!');

async function engineer(name: string, email: string) {
  const created = await client.post('/api/reps').set(office).send({ name, email, password: 'RepPassword123!', region: 'القاهرة' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return { id: created.body.user.id, headers: await login(email, 'RepPassword123!') };
}
const customer = async (name: string, repId: string) =>
  (await client.post('/api/customers').set(office).send({ name, repId })).body.customer.id;
const balanceOf = async (id: string) => (await client.get(`/api/sales/statement/${id}`).set(office)).body;

const me = await engineer('مهندس التحصيل', 'collect@test.local');
const other = await engineer('مهندس تاني التحصيل', 'collect2@test.local');
const mine = await customer('عميل التحصيل', me.id);
const theirs = await customer('عميل مهندس تاني', other.id);
await client.post('/api/sales/opening').set(office).send({ id: randomUUID(), customerId: mine, amount: 1000 });
const JPEG = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-bytes').toString('base64');

test('a pending request moves no money, and only its own engineer may file it', async () => {
  const request1 = { id: randomUUID(), customerId: mine, amount: 250, note: 'تحصيل من العميل', receiptImage: JPEG };
  const filed = await client.post('/api/field-collections').set(me.headers).send(request1);
  assert.equal(filed.status, 201, JSON.stringify(filed.body));
  assert.equal(filed.body.collection.status, 'pending');
  assert.equal(filed.body.collection.amount, 250, 'pounds out, piasters stored');

  // Nothing moved: the customer still owes the whole 1,000.
  const statement = await balanceOf(mine);
  assert.equal(statement.balance, 1000);
  assert.equal(statement.receipts.length, 0);

  // An engineer cannot file against a colleague's customer.
  const wrongCustomer = await client.post('/api/field-collections').set(me.headers).send({ id: randomUUID(), customerId: theirs, amount: 50 });
  assert.equal(wrongCustomer.status, 403);
  assert.equal(wrongCustomer.body.code, 'CUSTOMER_NOT_YOURS');

  // Nor see a colleague's request list.
  const otherList = (await client.get('/api/field-collections/mine').set(other.headers)).body.collections;
  assert.equal(otherList.length, 0);
  assert.equal((await client.get('/api/field-collections').set(me.headers)).status, 403, 'the office queue is admin-only');
});

test('a replay is the same request, a different amount is a conflict, and a bad image is refused', async () => {
  const id = randomUUID();
  const body = { id, customerId: mine, amount: 100 };
  assert.equal((await client.post('/api/field-collections').set(me.headers).send(body)).status, 201);
  const replay = await client.post('/api/field-collections').set(me.headers).send(body);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);

  const changed = await client.post('/api/field-collections').set(me.headers).send({ ...body, amount: 999 });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, 'REQUEST_CONFLICT');

  // Same id, filed by a different engineer: never the same request.
  const stolen = await client.post('/api/field-collections').set(other.headers).send(body);
  assert.equal(stolen.status, 409);

  // A string that is not an image data URL is refused rather than stored as a broken picture.
  const bogus = await client.post('/api/field-collections').set(me.headers).send({ id: randomUUID(), customerId: mine, amount: 10, receiptImage: 'data:text/html;base64,PHNjcmlwdD4=' });
  assert.equal(bogus.status, 400);
  // Zero and negative are not collections.
  assert.equal((await client.post('/api/field-collections').set(me.headers).send({ id: randomUUID(), customerId: mine, amount: 0 })).status, 400);
  assert.equal((await client.post('/api/field-collections').set(me.headers).send({ id: randomUUID(), customerId: mine, amount: -5 })).status, 400);
});

test('approving writes exactly one ordinary receipt; rejecting writes none', async () => {
  const approve = { id: randomUUID(), customerId: mine, amount: 400, note: 'تحصيل نقدي', receiptImage: JPEG };
  assert.equal((await client.post('/api/field-collections').set(me.headers).send(approve)).status, 201);

  const queue = (await client.get('/api/field-collections').set(office)).body.collections;
  const pending = queue.find((row: any) => row.id === approve.id);
  assert.ok(pending, 'the request reaches the office queue');
  assert.equal(pending.hasImage, true);

  // The photo is behind its own door.
  const image = await client.get(`/api/field-collections/${approve.id}/image`).set(office);
  assert.equal(image.status, 200);
  assert.equal(image.body.image, JPEG);
  assert.equal((await client.get(`/api/field-collections/${approve.id}/image`).set(other.headers)).status, 403);

  const approved = await client.patch(`/api/field-collections/${approve.id}`).set(office).send({ decision: 'approve', method: 'cash' });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.receiptId, approve.id, 'the receipt carries the request id — that is what makes it idempotent');

  const statement = await balanceOf(mine);
  assert.equal(statement.balance, 600, '1,000 − 400');
  assert.equal(statement.receipts.length, 1);
  assert.equal(statement.receipts[0].id, approve.id);
  assert.equal(statement.receipts[0].amount, 400);
  assert.equal(statement.receipts[0].method, 'cash');

  // Approving again is not a second payment.
  const again = await client.patch(`/api/field-collections/${approve.id}`).set(office).send({ decision: 'approve' });
  assert.equal(again.status, 200, 'the same decision repeated is accepted');
  assert.equal((await balanceOf(mine)).receipts.length, 1, 'and writes nothing new');

  // A different decision on a decided request is refused.
  const flip = await client.patch(`/api/field-collections/${approve.id}`).set(office).send({ decision: 'reject', reason: 'غلط' });
  assert.equal(flip.status, 409);
  assert.equal(flip.body.code, 'ALREADY_DECIDED');

  // Rejecting writes no money at all.
  const reject = { id: randomUUID(), customerId: mine, amount: 75 };
  assert.equal((await client.post('/api/field-collections').set(me.headers).send(reject)).status, 201);
  assert.equal((await client.patch(`/api/field-collections/${reject.id}`).set(office).send({ decision: 'reject' })).status, 400, 'a rejection needs a reason');
  assert.equal((await client.patch(`/api/field-collections/${reject.id}`).set(office).send({ decision: 'reject', reason: 'مفيش إيصال' })).status, 200);
  assert.equal((await balanceOf(mine)).balance, 600, 'the rejected request moved nothing');
  // The reason has to reach the man who filed it: a rejection he cannot read is a dead end.
  const mineRows = (await client.get('/api/field-collections/mine').set(me.headers)).body.collections;
  assert.equal(mineRows.find((row: any) => row.id === reject.id).reason, 'مفيش إيصال');
  const officeRows = (await client.get('/api/field-collections?status=rejected').set(office)).body.collections;
  assert.equal(officeRows.find((row: any) => row.id === reject.id).reason, 'مفيش إيصال');
  // A pending request carries no reason at all: there is no decision to explain yet.
  const stillPending = { id: randomUUID(), customerId: mine, amount: 15 };
  await client.post('/api/field-collections').set(me.headers).send(stillPending);
  const pendingRow = (await client.get('/api/field-collections/mine').set(me.headers)).body.collections.find((row: any) => row.id === stillPending.id);
  assert.equal(pendingRow.reason, '');
});

test('the engineer can cancel his own pending request, and a late retry cannot bring it back', async () => {
  const body = { id: randomUUID(), customerId: mine, amount: 60 };
  assert.equal((await client.post('/api/field-collections').set(me.headers).send(body)).status, 201);
  // Someone else's request cannot be cancelled.
  assert.equal((await client.delete(`/api/field-collections/${body.id}`).set(other.headers)).status, 403);
  assert.equal((await client.delete(`/api/field-collections/${body.id}`).set(me.headers)).status, 200);
  // The phone's outbox retries the original request: refused, not resurrected.
  const retry = await client.post('/api/field-collections').set(me.headers).send(body);
  assert.equal(retry.status, 409);
  assert.equal(retry.body.code, 'REQUEST_CANCELLED');
  assert.equal((await client.get('/api/field-collections/mine').set(me.headers)).body.collections.filter((row: any) => row.id === body.id).length, 0);
});

test('an approved request cannot be cancelled, because that money already moved', async () => {
  const body = { id: randomUUID(), customerId: mine, amount: 30 };
  assert.equal((await client.post('/api/field-collections').set(me.headers).send(body)).status, 201);
  assert.equal((await client.patch(`/api/field-collections/${body.id}`).set(office).send({ decision: 'approve' })).status, 200);
  const cancel = await client.delete(`/api/field-collections/${body.id}`).set(me.headers);
  assert.equal(cancel.status, 409);
  assert.equal(cancel.body.code, 'ALREADY_DECIDED');
});

/**
 * The decisions that only show up when two people click at once, or when the customer is stopped
 * between filing and approval. Each one is a way the office could record money twice or claim it
 * recorded money it did not.
 */
test('two different managers deciding at the same instant: one wins, the other is told it was decided', async () => {
  // A second admin, so this is two colleagues, not one person retrying his own request.
  const created = await client.post('/api/staff').set(office).send({ name: 'مدير تاني للتحصيل', email: 'collect-office2@test.local', password: 'AdminPassword456!', accessScope: 'full' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const second = await login('collect-office2@test.local', 'AdminPassword456!');
  const id = randomUUID();
  await client.post('/api/field-collections').set(me.headers).send({ id, customerId: mine, amount: 100 });
  const [first, rival] = await Promise.all([
    client.patch(`/api/field-collections/${id}`).set(office).send({ decision: 'approve', method: 'cash' }),
    client.patch(`/api/field-collections/${id}`).set(second).send({ decision: 'approve', method: 'transfer' }),
  ]);
  assert.deepEqual([first.status, rival.status].sort(), [200, 409], 'exactly one person is told the decision was made');
  const statement = await balanceOf(mine);
  assert.equal(statement.receipts.filter((r: any) => r.id === id).length, 1, 'one receipt, not two');
});

test('a customer stopped between filing and approval cannot be approved, and no money is written', async () => {
  const id = randomUUID();
  await client.post('/api/field-collections').set(me.headers).send({ id, customerId: mine, amount: 25 });
  await client.patch(`/api/customers/${mine}`).set(office).send({ active: false });
  const before = (await balanceOf(mine)).receipts.length;
  const approve = await client.patch(`/api/field-collections/${id}`).set(office).send({ decision: 'approve' });
  assert.equal(approve.status, 409);
  assert.equal(approve.body.code, 'CONFLICT');
  assert.equal((await balanceOf(mine)).receipts.length, before, 'a stopped customer gets no receipt');
  await client.patch(`/api/customers/${mine}`).set(office).send({ active: true });
});

test('an image that is too long is refused with a sentence, not a bare 413', async () => {
  const huge = 'data:image/png;base64,' + 'A'.repeat(600_000);
  const refused = await client.post('/api/field-collections').set(me.headers).send({ id: randomUUID(), customerId: mine, amount: 10, receiptImage: huge });
  assert.equal(refused.status, 400);
  assert.match(String(refused.body.error), /أطول من المسموح/, 'the engineer can read why');
});
