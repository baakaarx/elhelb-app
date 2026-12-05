import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { replayOutboxActions } from '../../mobile/src/outboxReplay.js';
import type { OutboxItem } from '../../mobile/src/types.js';

class MemoryQueue {
  items: OutboxItem[];
  constructor(items: OutboxItem[]) { this.items = items.map(item => ({ ...item })); }
  async remove(key: string) { this.items = this.items.filter(item => item.key !== key); }
  async bump(key: string) { this.items = this.items.map(item => item.key === key ? { ...item, attempts: item.attempts + 1 } : item); }
  async reject(key: string) { this.items = this.items.map(item => item.key === key ? { ...item, rejected: true } : item); }
  async unreject(key: string) { this.items = this.items.map(item => item.key === key ? { ...item, rejected: false } : item); }
  async replacePayload(key: string, payload: unknown) { this.items = this.items.map(item => item.key === key ? { ...item, payload: JSON.stringify(payload) } : item); }
}
const at = { key: 'a', attempts: 0, createdAt: 1 } as const;
const orderPayload = (visitId: string) => ({ customerId: randomUUID(), visitId, lines: [{ productId: randomUUID(), quantity: 2 }], note: 'طلبية' });

test('an order stuck behind a permanently refused visit is sent without it', async () => {
  /*
   * The visit was refused with a 4xx — the customer moved to another engineer — so its id never
   * leaves the retry set, and the order behind it was blocked on every pass, forever. An order is
   * the document that carries the sale; it has to reach the office even when the visit it was
   * recorded under never will.
   */
  const visitId = randomUUID();
  const queue = new MemoryQueue([
    { ...at, key: 'visit', kind: 'visit-checkin', payload: JSON.stringify({ id: visitId, customerId: randomUUID(), location: { lat: 31.2, lng: 29.9, accuracy: 5 }, recordedAt: 1 }), rejected: true },
    { ...at, key: 'order', kind: 'order', payload: JSON.stringify(orderPayload(visitId)) },
  ]);
  const sentOrders: Array<{ visitId?: string | null }> = [];
  await replayOutboxActions(queue.items, queue, {
    checkIn: async () => {},
    checkOut: async () => {},
    report: async () => {},
    dailyReport: async () => {},
    createOrder: async order => { sentOrders.push(order as { visitId?: string | null }); },
  }, {});
  assert.equal(sentOrders.length, 1, 'the order left the phone');
  assert.equal(sentOrders[0].visitId, null, 'and it no longer claims a visit that will never exist');
  assert.ok(!queue.items.some(item => item.key === 'order'), 'the queue let it go');
  // The visit itself is still on the phone, for the office to reconcile.
  assert.ok(queue.items.some(item => item.key === 'visit'), 'a refused visit is never silently deleted');
});

test('an order waits while its visit can still arrive', async () => {
  // The other half of the rule: a check-in that failed with a retryable error must still hold its
  // dependent order back, or the office receives a sale attached to a visit it has not seen yet.
  const visitId = randomUUID();
  const queue = new MemoryQueue([
    { ...at, key: 'visit', kind: 'visit-checkin', payload: JSON.stringify({ id: visitId, customerId: randomUUID(), location: { lat: 31.2, lng: 29.9, accuracy: 5 }, recordedAt: 1 }) },
    { ...at, key: 'order', kind: 'order', payload: JSON.stringify(orderPayload(visitId)) },
  ]);
  const sent: unknown[] = [];
  await replayOutboxActions(queue.items, queue, {
    checkIn: async () => { throw Object.assign(new Error('الشبكة'), { status: 0 }); },
    checkOut: async () => {}, report: async () => {}, dailyReport: async () => {},
    createOrder: async order => { sent.push(order); },
  }, {});
  assert.equal(sent.length, 0, 'the order stays behind a visit that can still succeed');
  assert.ok(queue.items.some(item => item.key === 'order'));
  assert.ok(queue.items.every(item => item.kind !== 'order' || JSON.parse(item.payload).visitId === visitId), 'and nothing was detached from it');
});

test('the office sees what a phone is holding', async () => {
  const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'outbox@test.local', adminPassword: 'AdminPassword123!', retentionDays: 365, loginRateLimit: { windowMs: 60000, limit: 5000 } });
  try {
    const client = request(instance.app);
    const adminToken = (await client.post('/api/auth/login').send({ email: 'outbox@test.local', password: 'AdminPassword123!' })).body.token;
    await client.post('/api/reps').set({ Authorization: `Bearer ${adminToken}` }).send({ name: 'مهندس المعلّق', email: 'outbox-rep@test.local', password: 'RepPassword123!', region: 'الاسكندرية' });
    const token = (await client.post('/api/auth/login').send({ email: 'outbox-rep@test.local', password: 'RepPassword123!' })).body.token;
    const rep = { Authorization: `Bearer ${token}` };
    const before = instance.overview().reps.find((row: { name: string }) => row.name === 'مهندس المعلّق');
    assert.equal(before.outbox, null, 'a phone that reports nothing reads as unknown, not as all clear');
    assert.equal((await client.get('/api/me/shift?snapshot=0&pending=3&rejected=1').set(rep)).status, 200);
    const after = instance.overview().reps.find((row: { name: string }) => row.name === 'مهندس المعلّق');
    assert.deepEqual({ pending: after.outbox.pending, rejected: after.outbox.rejected }, { pending: 3, rejected: 1 });
    // A phone that sends nonsense is refused without breaking the poll it depends on.
    assert.equal((await client.get('/api/me/shift?snapshot=0&pending=-5&rejected=1').set(rep)).status, 200);
    assert.equal(instance.overview().reps.find((row: { name: string }) => row.name === 'مهندس المعلّق').outbox.pending, 3, 'a bad count does not overwrite a good one');
  } finally { await instance.close(); }
});
