import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { distanceMeters } from '../src/geo.js';
import { replayLocationOutbox } from '../../mobile/src/locationQueue.js';
import { displayRoute, routeSegments } from '../../dashboard/src/routeDisplay.js';
import type { GeoPoint } from '../../mobile/src/types.js';
import { IDBFactory } from 'fake-indexeddb';

/*
 * محاكاة مهندس الشبكة بتقطع وترجع وهو ماشي برج ورا برج.
 *
 * The phone keeps its fix log running through the outage — only the upload stops — so the queued
 * points carry the timestamps of the walk itself. This file walks that whole story against the
 * real API and the real map code:
 *
 *   1. a live stretch while the signal is good,
 *   2. an outage where every fix is kept on the phone and the flush fails,
 *   3. the reconnect that drains the queue,
 *   4. a fix that only reaches the server after «يوم عمل» was closed — the delivery a delayed
 *      tower hands over when the engineer is already back in the office.
 *
 * The assertion at the end is the one the map cares about: the route for the day comes back with
 * every fix, in walking order, drawn as ONE unbroken line, and the distance counts the stretch
 * that was recorded offline.
 */
const storage = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: k => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, v); },
  removeItem: k => { storage.delete(k); }, clear: () => storage.clear(), key: () => null, length: 0,
} as Storage;
let lockTail: Promise<unknown> = Promise.resolve();
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { locks: { request: (_name: string, _options: unknown, callback: () => unknown) => {
    const next = lockTail.then(callback); lockTail = next.catch(() => {}); return next;
  } } },
});
const { resetForTests } = await import('../../mobile/src/outboxStore.js');
const { createQueue } = await import('../../mobile/src/queue.web.js');
(globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
resetForTests();

const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'route-sim@test.local', adminPassword: 'AdminPassword123!', retentionDays: 365, loginRateLimit: { windowMs: 60000, limit: 5000 } });
const client = request(instance.app);
test.after(async () => { await instance.close(); });

const admin = (await client.post('/api/auth/login').send({ email: 'route-sim@test.local', password: 'AdminPassword123!' })).body.token;
await client.post('/api/reps').set('Authorization', `Bearer ${admin}`).send({ name: 'مهندس المحاكاة', email: 'route-sim-rep@test.local', password: 'RepPassword123!', region: 'الإسكندرية' });
const repLogin = (await client.post('/api/auth/login').send({ email: 'route-sim-rep@test.local', password: 'RepPassword123!' })).body;
const token = repLogin.token as string;
const repId = repLogin.user.id as string;
const auth = { Authorization: `Bearer ${token}` };

test('the network cuts mid-walk and returns: the day route still comes back whole', async () => {
  const started = await client.post('/api/shifts/start').set(auth).send({
    consentVersion: '1.0', deviceId: 'sim-walk-phone',
    location: { lat: 31.2, lng: 29.9, accuracy: 8 },
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const shift = started.body.shift.id as string;
  // The whole walk sits in the last few minutes of the day: a fix is never in the future, and the
  // day «يوم عمل» was opened is moved back so every step of the walk falls inside it.
  const t0 = Date.now() - (11 * 30 + 5) * 1000;
  instance.store.run('UPDATE shifts SET started_at=? WHERE id=?', t0 - 60000, shift);
  // The fix «يوم عمل» recorded at the opening is moved to the opening moment too — it leads the walk.
  instance.store.run('UPDATE locations SET recorded_at=? WHERE user_id=? AND shift_id=?', t0 - 60000, repId, shift);
  // The walk: one fix every 30 seconds, ~28 m apart — a person moving, not a teleport.
  const makePoint = (index: number, at: number): GeoPoint => ({
    id: randomUUID(), shiftId: shift,
    lat: 31.2 + index * 0.00025, lng: 29.9, accuracy: 8,
    speed: 1.4, heading: 90, battery: 70, recordedAt: at,
  });
  const at = (seconds: number) => t0 + seconds * 1000;
  const send = async (points: GeoPoint[]) => {
    const r = await client.post('/api/locations').set(auth).send({ points });
    if (r.status !== 200) throw Object.assign(new Error(r.body.error), { status: r.status, code: r.body.code });
    return r.body as { accepted: number; duplicates: number };
  };
  const offlineSend = async (_points: GeoPoint[]) => {
    throw Object.assign(new Error('الشبكة مقطوعة'), { status: 0 });
  };

  const queue = await createQueue();

  // 1. The good-signal stretch: two fixes go straight up.
  const live1 = makePoint(0, at(0));
  const live2 = makePoint(1, at(30));
  const firstPush = await send([live1]);
  assert.equal(firstPush.accepted, 1, JSON.stringify(firstPush));
  const secondPush = await send([live2]);
  assert.equal(secondPush.accepted, 1, JSON.stringify(secondPush));

  // 2. The cut: the walk continues, the upload does not. Every fix is kept on the phone.
  const lost = [2, 3, 4, 5, 6, 7, 8, 9].map(i => makePoint(i, at(i * 30)));
  for (const point of lost) await queue.add('location', point);
  assert.equal(await replayLocationOutbox(await queue.listForReplay(200), queue, offlineSend), 0, 'the offline flush must not confirm anything');
  assert.equal(await queue.count(), lost.length, 'every fix recorded during the outage stays on the phone');

  // 3. The signal comes back: the queue drains into the same day.
  const drained = await replayLocationOutbox(await queue.listForReplay(200), queue, send);
  assert.equal(drained, lost.length, 'the reconnect drains the whole outage');
  assert.equal(await queue.count(), 0);

  // 4. One more live fix while the signal is good again.
  const live3 = makePoint(10, at(10 * 30));
  assert.equal((await send([live3])).accepted, 1);

  // 5. «يوم عمل» closes on the app, then a fix recorded before the close finally reaches the
  //    server — a delayed tower delivery arriving after the shift was already stopped.
  const late = makePoint(11, at(11 * 30));
  await queue.add('location', late);
  const stopped = await client.post('/api/shifts/stop').set(auth).send({});
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  const lateDrained = await replayLocationOutbox(await queue.listForReplay(200), queue, send);
  assert.equal(lateDrained, 1, 'a fix recorded inside the day is accepted even after the day was closed');
  assert.equal(await queue.count(), 0, 'nothing is left stuck on the phone');

  // The day's route: every fix, in walking order — the offline stretch included, in place.
  const route = (await client.get(`/api/reps/${repId}/route`).set(auth)).body;
  // The opening fix of «يوم عمل» leads the walk; every fix the phone made — offline included —
  // follows in the order it was walked.
  const opening = instance.store.get('SELECT point_id AS id FROM locations WHERE user_id=? AND shift_id=?', repId, shift) as { id: string };
  const expectedIds = [opening.id, live1.id, live2.id, ...lost.map(p => p.id), live3.id, late.id];
  assert.equal(route.pointCount, expectedIds.length, `the route must hold every fix, got ${route.pointCount}`);
  assert.deepEqual(route.points.map((p: { id: string }) => p.id), expectedIds,
    'the fixes arrive in the order they were walked, offline or not');
  const stamps = route.points.map((p: { recordedAt: number }) => p.recordedAt);
  assert.deepEqual(stamps, [...stamps].sort((a, b) => a - b), 'recorded time never runs backwards on the map');

  // The shape the manager sees: one unbroken line, not a chain of pieces.
  const drawn = displayRoute(route.points);
  assert.equal(drawn.filter(point => point.breakBefore).length, 1,
    'the whole walk draws as a single segment — the outage must not break the line');
  assert.equal(routeSegments(drawn).length, 1);

  // The distance counts the stretch that was only ever recorded offline.
  assert.equal(route.distanceMeters, Math.round(distanceMeters(route.points as Parameters<typeof distanceMeters>[0])),
    'the offline stretch is measured like any other part of the walk');
  assert.ok(route.distanceMeters > 250, `the walk is a real walk (${route.distanceMeters} m)`);
});
