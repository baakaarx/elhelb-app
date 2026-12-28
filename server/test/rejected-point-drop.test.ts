import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { replayLocationOutbox } from '../../mobile/src/locationQueue.js';
import type { GeoPoint, OutboxItem } from '../../mobile/src/types.js';

/*
 * A fix refused as outside its shift can never be accepted later: the shift window does not move
 * unless the office rewrites the closing time, and in practice nobody does. Keeping the row meant
 * the "points saved on the phone" warning stayed on screen forever. Rejected rows are only resent
 * on a manual retry, so a second refusal (attempts >= 1) means the engineer already retried —
 * the row is dropped then, and only then. Every other refusal keeps the kept-for-review
 * behaviour, because those causes are fixable on the phone and a retry can succeed.
 */
class FakeQueue {
  removed: string[] = [];
  rejected: Array<{ id: string; code?: string }> = [];
  bumped: string[] = [];
  async remove(id: string) { this.removed.push(id); }
  async bump(id: string) { this.bumped.push(id); }
  async reject(id: string, code?: string) { this.rejected.push({ id, code }); }
}
const point = (id: string): GeoPoint => ({ id, shiftId: randomUUID(), lat: 31.2, lng: 29.9, accuracy: 8, speed: null, heading: null, battery: null, recordedAt: Date.now() });
const item = (p: GeoPoint, attempts: number): OutboxItem => ({ key: p.id, kind: 'location', payload: JSON.stringify(p), createdAt: Date.now(), attempts, rejected: attempts > 0 });
const refusedWith = (code: string) => async (points: GeoPoint[]) => ({ accepted: 0, duplicates: 0, refused: points.map(p => ({ id: p.id, code })) });

test('first outside-shift refusal keeps the point for a manual retry', async () => {
  const q = new FakeQueue(); const p = point(randomUUID());
  const sent = await replayLocationOutbox([item(p, 0)], q, refusedWith('LOCATION_OUTSIDE_SHIFT'));
  assert.equal(sent, 0);
  assert.deepEqual(q.rejected, [{ id: p.id, code: 'LOCATION_OUTSIDE_SHIFT' }]);
  assert.deepEqual(q.removed, []);
});

test('an outside-shift point refused again on the manual retry is dropped', async () => {
  const q = new FakeQueue(); const p = point(randomUUID());
  await replayLocationOutbox([item(p, 1)], q, refusedWith('LOCATION_OUTSIDE_SHIFT'));
  assert.deepEqual(q.removed, [p.id]);
  assert.deepEqual(q.rejected, []);
  assert.deepEqual(q.bumped, []);
});

test('other refusals are still kept after a retry', async () => {
  const q = new FakeQueue(); const p = point(randomUUID());
  await replayLocationOutbox([item(p, 1)], q, refusedWith('LOCATION_PINNED_PROVIDER'));
  assert.deepEqual(q.removed, []);
  assert.deepEqual(q.rejected, [{ id: p.id, code: 'LOCATION_PINNED_PROVIDER' }]);
});
