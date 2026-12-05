import assert from 'node:assert/strict';
import test from 'node:test';
import { outboxCounts } from '../../mobile/src/outboxCounts.js';
import type { OutboxItem } from '../../mobile/src/types.js';

/**
 * «Unknown» and «zero» are different sentences, and only one of them is true.
 *
 * The phone reports what it is holding on a poll the office reads every fifteen seconds. The whole
 * point of that counter — written in the commit that added it — is that a phone which cannot say
 * anything must not read as a phone with nothing to send. The first version of the function did
 * exactly that: it caught every failure and returned `{pending: 0, rejected: 0}`, so an unreadable
 * queue printed «all clear» over an order and a refused visit that were still sitting on the device.
 *
 * `outboxCounts` returns `null` when it cannot read the queue, and the caller leaves the counts off
 * the request entirely. The tests below stand in for the two states a phone is actually in: storage
 * that cannot be read, and a queue that answers.
 */
const queueWith = (items: OutboxItem[], owner: string | null = 'engineer-1') => async () => ({
  snapshot: async () => ({ owner, count: items.length, items }),
  // The rest of the contract is not used here; a narrower stub keeps the test honest about that.
}) as any;
const ownerOf = async (id: string | null) => id;

test('an unreadable queue reports «unknown», never a reassuring zero', async () => {
  const counts = await outboxCounts(
    async () => { throw new Error('storage is unavailable'); },
    ownerOf,
    'engineer-1',
  );
  assert.equal(counts, null,
    'a queue that cannot be read must not claim the phone is holding nothing');
});

test('a readable queue counts the work, and a location point is not work', async () => {
  /*
   * GPS points are sent in their own batch and are not what the office means by «this phone is
   * holding something». Counting them would show every engineer mid-shift as permanently behind.
   */
  const items = [
    { key: 'a', kind: 'order', payload: '{"id":"a"}', createdAt: 1, attempts: 0 },
    { key: 'b', kind: 'report', payload: '{"id":"b"}', createdAt: 2, attempts: 0, rejected: true },
    { key: 'c', kind: 'location', payload: '{"id":"c"}', createdAt: 3, attempts: 0 },
  ] as OutboxItem[];
  const counts = await outboxCounts(queueWith(items), ownerOf, 'engineer-1');
  assert.ok(counts, 'a readable queue answers');
  assert.equal(counts.pending, 1, 'the order is pending; the GPS point is not counted');
  assert.equal(counts.rejected, 1, 'the refused report is reported as refused');
});

test('an empty queue is a truthful zero, and the phone says so', async () => {
  const counts = await outboxCounts(queueWith([]), ownerOf, 'engineer-1');
  assert.deepEqual(counts, { pending: 0, rejected: 0 },
    'nothing to send is a real answer — it is the failure case that must not look like this');
});

test('another account\'s rows are not reported as this engineer\'s work', async () => {
  /*
   * The rows belong to a different engineer. Reporting them would put «this phone is holding an
   * order» next to the wrong name on the office screen, and the engineer who actually owns them
   * would still read «all clear» on their own phone. Zero here means «nothing of *mine*», which is
   * true and useful; the owner's own phone reports their rows when they sign in.
   */
  const items = [{ key: 'x', kind: 'order', payload: '{"id":"x"}', createdAt: 1, attempts: 0, rejected: true }] as OutboxItem[];
  const counts = await outboxCounts(queueWith(items, 'someone-else'), ownerOf, 'engineer-1');
  assert.deepEqual(counts, { pending: 0, rejected: 0 },
    'another account\'s work is not this engineer\'s to report');
});
