import assert from 'node:assert/strict';
import test from 'node:test';
import request from 'supertest';
import { io as connect, type Socket } from 'socket.io-client';
import { createApp } from '../src/app.js';

/*
 * A dashboard that keeps a socket open used to wipe the KPI cache and fan an overview out to every
 * admin on each connect and each disconnect. Nothing a socket does changes one row that those KPIs
 * are computed from: distance, visits, reports and collections are all read from the tables, and
 * presence is derived from the socket adapter and from `last_seen` at request time. So the cache
 * was being thrown away — and every open dashboard made to rebuild the full rollup — for a change
 * that never happened. A manager who leaves a tab open and a phone that reconnects on a weak signal
 * did this repeatedly, which is where the cost came from.
 *
 * These tests pin the cost: connecting must not make the next KPI request recompute.
 */
const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'socket-kpi@test.local', adminPassword: 'AdminPassword123!', retentionDays: 365, loginRateLimit: { windowMs: 60000, limit: 5000 } });
const { app, store, httpServer } = instance;
const client = request(app);
test.after(async () => instance.close());
const admin = (await client.post('/api/auth/login').send({ email: 'socket-kpi@test.local', password: 'AdminPassword123!' })).body.token;
await client.post('/api/reps').set('Authorization', `Bearer ${admin}`).send({ name: 'مهندس الكاش', email: 'socket-kpi-rep@test.local', password: 'RepPassword123!', region: 'الاسكندرية' });
const repToken = (await client.post('/api/auth/login').send({ email: 'socket-kpi-rep@test.local', password: 'RepPassword123!' })).body.token;
const auth = { Authorization: `Bearer ${admin}` };

/** Counts queries against the tables the rollup reads, so a recompute is visible. */
function countingStore() {
  let reads = 0;
  const originalAll = store.all.bind(store);
  (store as unknown as { all: typeof originalAll }).all = ((sql: string, ...rest: unknown[]) => {
    if (/FROM\s+(visits|reports|daily_reports|locations|users)\b/i.test(sql)) reads++;
    return (originalAll as (...args: unknown[]) => unknown)(sql, ...rest);
  }) as typeof originalAll;
  return { reads: () => reads };
}

async function ready() {
  return await new Promise<number>(resolve => {
    httpServer.listen(0, '127.0.0.1', () => resolve((httpServer.address() as { port: number }).port));
  });
}

test('a socket connecting or disconnecting does not invalidate the KPI cache', async () => {
  const port = await ready();
  assert.ok(port, 'server is listening');
  // Count from before the first request, so the cold read is visible too.
  const counter = countingStore();
  await client.get('/api/kpis?from=2026-01-01&to=2026-01-31').set(auth);
  const cold = counter.reads();
  assert.ok(cold > 0, 'a cold request reads the tables');

  // Same request again while nothing changed: served from the cache, with no reads at all.
  const before = counter.reads();
  await client.get('/api/kpis?from=2026-01-01&to=2026-01-31').set(auth);
  assert.equal(counter.reads() - before, 0, 'a repeated request is served from the cache');

  const socket = connect(`http://127.0.0.1:${port}`, { auth: { token: repToken }, transports: ['websocket'] });
  await new Promise<void>((resolve, reject) => { socket.on('connect', () => resolve()); socket.on('connect_error', reject); });
  socket.close();
  await new Promise<void>(resolve => setTimeout(resolve, 250));

  const afterSocket = counter.reads();
  await client.get('/api/kpis?from=2026-01-01&to=2026-01-31').set(auth);
  assert.equal(counter.reads() - afterSocket, 0, 'a socket connect and disconnect did not clear the cache');
});

test('a write that changes the numbers still clears the cache', async () => {
  // The point is not to cache longer — it is to clear only when something changed. A shift start
  // is such a change, and it must still be visible on the next KPI request.
  await client.get('/api/kpis?from=2026-01-01&to=2026-01-31').set(auth);
  const counter = countingStore();
  await client.post('/api/shifts/start').set('Authorization', `Bearer ${repToken}`).send({ consentVersion: '1.0', deviceId: 'socket-kpi-phone', location: { lat: 31.2, lng: 29.9, accuracy: 8 } });
  await client.get('/api/kpis?from=2026-01-01&to=2026-01-31').set(auth);
  assert.ok(counter.reads() > 0, 'a write invalidated the cache');
});
