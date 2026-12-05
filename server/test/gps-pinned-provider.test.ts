import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import type { GeoPoint } from '../../mobile/src/types.js';

/*
 * A spoofed location is usually not a jump — it is a *pinned* coordinate.
 *
 * The spoofer's commonest use is to sit at home and appear to be on the route: every fix reports the
 * same point, forever, with the same accuracy. `implausibleMove` cannot see that, because a movement
 * of zero metres is the most plausible movement there is. `identicalRun` exists for exactly this
 * shape and was exported and tested, but nothing in the handler called it, so a pinned provider
 * wrote a day of fiction and the map drew it beside honest engineers.
 *
 * The refusal has to stay narrow. A real engineer parks, waits at a red light, sits through a long
 * visit — real GPS still wobbles by metres between fixes, and the accuracy estimate wobbles with it.
 * Only a *whole batch* of byte-identical fixes is refused here.
 */
const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'pinned@test.local', adminPassword: 'AdminPassword123!', retentionDays: 365, loginRateLimit: { windowMs: 60000, limit: 5000 } });
const client = request(instance.app);
test.after(async () => instance.close());
const admin = (await client.post('/api/auth/login').send({ email: 'pinned@test.local', password: 'AdminPassword123!' })).body.token;
await client.post('/api/reps').set('Authorization', `Bearer ${admin}`).send({ name: 'مهندس مزيّف', email: 'pinned-rep@test.local', password: 'RepPassword123!', region: 'الاسكندرية' });
const token = (await client.post('/api/auth/login').send({ email: 'pinned-rep@test.local', password: 'RepPassword123!' })).body.token;
const auth = { Authorization: `Bearer ${token}` };
const start = await client.post('/api/shifts/start').set(auth).send({ consentVersion: '1.0', deviceId: 'pinned-phone', location: { lat: 31.2, lng: 29.9, accuracy: 8 } });
assert.equal(start.status, 200);
const shift = start.body.shift.id;
const started = Date.now() - 60 * 60000;
instance.store.run('UPDATE shifts SET started_at=? WHERE id=?', started, shift);

const point = (id: string, at: number, lat: number, lng: number, accuracy: number, shiftId = shift): GeoPoint =>
  ({ id, shiftId, lat, lng, accuracy, speed: null, heading: null, battery: null, recordedAt: at });
const stored = (ids: string[]) =>
  instance.store.all('SELECT point_id FROM locations WHERE shift_id=?', shift).map((row: { point_id: string }) => row.point_id)
    .filter((id: string) => ids.includes(id)).sort();

test('a whole batch of byte-identical fixes is refused, and not stored', async () => {
  // Twenty fixes over ten minutes, all at the same coordinate with the same accuracy: what a pinned
  // provider emits and what a real receiver never does.
  const ids = Array.from({ length: 20 }, () => randomUUID());
  const points = ids.map((id, index) => point(id, started + 600000 + index * 30000, 31.2, 29.9, 8));
  const response = await client.post('/api/locations').set(auth).send({ points });
  assert.equal(response.status, 200, 'the batch itself is not refused');
  assert.equal(response.body.accepted, 0, 'no pinned fix was stored');
  assert.deepEqual(response.body.refused.map((item: { code: string }) => item.code), ids.map(() => 'LOCATION_PINNED_PROVIDER'),
    'each fix is refused by name for its reason');
  assert.deepEqual(stored(ids), [], 'the table has none of them');
});

test('an honest engineer who has not moved still records, because real GPS wobbles', async () => {
  // Parked for ten minutes — a red light, a warehouse stop, a long visit. Every fix is a few metres
  // from the last and the accuracy estimate moves too, which is exactly what `identicalRun` requires
  // before it calls a run pinned.
  const ids = Array.from({ length: 20 }, () => randomUUID());
  const points = ids.map((id, index) => {
    const wobble = (index % 5) * 0.00001;
    return point(id, started + 1200000 + index * 30000, 31.2001 + wobble, 29.9187 + wobble, 8 + (index % 3));
  });
  const response = await client.post('/api/locations').set(auth).send({ points });
  assert.equal(response.status, 200);
  assert.equal(response.body.accepted, 20, 'a stationary engineer is not a suspect');
  assert.equal(response.body.refused ?? null, null, 'nothing was refused for being pinned');
  assert.deepEqual(stored(ids), [...ids].sort(), 'all twenty reached the table');
});

test('a short batch of identical fixes is not enough to accuse anyone', async () => {
  // Under the run length. Two fixes at the same spot is a stopped car, not a spoofer; there is not
  // enough evidence to throw away tracking on.
  const ids = Array.from({ length: 5 }, () => randomUUID());
  const points = ids.map((id, index) => point(id, started + 1900000 + index * 120000, 31.2001, 29.9187, 8));
  const response = await client.post('/api/locations').set(auth).send({ points });
  assert.equal(response.status, 200);
  assert.equal(response.body.accepted, 5);
  assert.deepEqual(stored(ids), [...ids].sort());
});

test('a batch that starts moving after the pinned run is still evidence of movement, so it is stored', async () => {
  // The run is judged over the *whole* batch: one honest fix and the batch is not a flat line.
  const ids = Array.from({ length: 20 }, () => randomUUID());
  const points = ids.map((id, index) => point(id, started + 2400000 + index * 30000,
    index === 19 ? 31.21 : 31.2, index === 19 ? 29.91 : 29.9, 8));
  const response = await client.post('/api/locations').set(auth).send({ points });
  assert.equal(response.status, 200);
  assert.equal(response.body.accepted, 20);
  assert.deepEqual(stored(ids), [...ids].sort());
});
