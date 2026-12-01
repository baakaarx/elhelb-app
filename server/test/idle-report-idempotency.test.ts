import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { io as connectClient, type Socket } from 'socket.io-client';
import { createApp } from '../src/app.js';
import { tokenHash } from '../src/auth.js';

/**
 * The phone's «تبرير الوقوف» (idle justification).
 *
 * The engineer writes why the phone stopped moving, the app attaches a fresh GPS fix and the
 * office sees it next to the silent rep. The reply is a new row each time: pressing send twice,
 * or losing the reply and retrying, used to file the same justification again — two rows for one
 * stop, and a manager counting «سكون» events that never happened. The phone now names the
 * operation, so the same ID is the same justification.
 */
const config = {
  dbPath: ':memory:', production: false, retentionDays: 365, timezone: 'Africa/Cairo',
  adminEmail: 'admin@idle.test', adminPassword: 'TestPassword123!', allowedOrigins: [], port: 0,
  staleGpsMinutes: 10, idleReasonMinutes: 60,
};
const instance = createApp(config);
const { app, store, httpServer } = instance;
const client = request(app);
test.after(async () => { await instance.close(); });

const HOUR = 3600000;
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const admin = async () => String((await client.post('/api/auth/login')
  .send({ email: config.adminEmail, password: config.adminPassword })).body.token);
async function makeRep(tag: string) {
  // Resolve the token before building the request; awaiting inside supertest's chain detaches it.
  const adminToken = await admin();
  const created = await client.post('/api/reps').set(auth(adminToken))
    .send({ region: 'منطقة اختبار', name: `مهندس تجربة ${tag}`, email: `${tag}.${Date.now()}@idle.test`, password: 'RepPassword123!' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = String(created.body.user.id), token = randomBytes(32).toString('base64url');
  store.run('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)',
    tokenHash(token), id, Date.now() + HOUR, Date.now());
  const started = await client.post('/api/shifts/start').set(auth(token))
    .send({ consentVersion: '1.0', deviceId: `device-${id.slice(0, 6)}`, location: { lat: 31.2, lng: 29.9, accuracy: 8 } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  return { id, token, device: `device-${id.slice(0, 6)}` };
}
const justify = (rep: { token: string; device: string }, id: string, reason = 'انتظار عميل في المزرعة') =>
  client.post('/api/shifts/idle').set(auth(rep.token))
    .send({ id, reason, location: { lat: 31.2, lng: 29.9, accuracy: 9 }, deviceId: rep.device });
const rows = (loginId: string) => Number(store.get('SELECT COUNT(*) AS c FROM idle_reports WHERE user_id=?', loginId)?.c || 0);

test('the same idle justification is stored once and confirmed on retry', async () => {
  const rep = await makeRep('idle');
  const id = randomUUID();
  const first = await justify(rep, id);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.id, id);
  assert.equal(first.body.duplicate, false);
  const again = await justify(rep, id);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.id, id);
  assert.equal(again.body.duplicate, true);
  assert.equal(rows(rep.id), 1);
});

test('reusing an idle ID for a different reason or location is refused, not overwritten', async () => {
  const rep = await makeRep('idle-conflict');
  const id = randomUUID();
  assert.equal((await justify(rep, id)).status, 201);
  const changedReason = await justify(rep, id, 'عطل في السيارة على الطريق الزراعي');
  assert.equal(changedReason.status, 409, JSON.stringify(changedReason.body));
  assert.equal(changedReason.body.code, 'IDLE_REPORT_IN_USE');
  const other = await makeRep('idle-conflict-other');
  // Another engineer cannot claim an ID that already belongs to a colleague.
  const stolen = await justify({ ...other, device: other.device }, id);
  assert.equal(stolen.status, 409, JSON.stringify(stolen.body));
  assert.equal(rows(rep.id), 1);
  assert.equal(rows(other.id), 0);
});

test('an older phone that sends no ID keeps its behavior', async () => {
  const rep = await makeRep('idle-legacy');
  const legacy = await client.post('/api/shifts/idle').set(auth(rep.token))
    .send({ reason: 'استراحة قصيرة بعد عودة من الزيارة', location: { lat: 31.2, lng: 29.9, accuracy: 9 }, deviceId: rep.device });
  assert.equal(legacy.status, 201, JSON.stringify(legacy.body));
  assert.equal(rows(rep.id), 1);
});

test('a new idle justification reaches the live dashboard, and the retry does not send it twice', async () => {
  // The manager's alert «سكون بدون تبرير» disappears only when the overview is recomputed. The
  // first save must push that update; otherwise the office keeps seeing an unexplained stop —
  // and a retried save (a lost reply) must not raise a second event for one justification.
  const rep = await makeRep('idle-live');
  const port = await new Promise<number>(resolve => {
    httpServer.listen(0, '127.0.0.1', () => resolve((httpServer.address() as { port: number }).port));
  });
  const socket: Socket = connectClient(`http://127.0.0.1:${port}`,
    { auth: { token: await admin() }, reconnection: false, transports: ['websocket'] });
  const events: Array<{ serverTime: number }> = [];
  await new Promise<void>((resolve, reject) => {
    socket.on('overview', data => events.push(data));
    socket.on('connect_error', reject);
    socket.on('connect', () => {
      const until = Date.now() + 4000, wait = () => (events.length ? resolve() : Date.now() > until ? reject(new Error('timeout')) : setTimeout(wait, 50));
      wait();
    });
  });
  const startedAt = Date.now();
  const id = randomUUID();
  assert.equal((await justify(rep, id)).status, 201);
  const seen = await new Promise<{ serverTime: number }>((resolve, reject) => {
    const until = Date.now() + 4000;
    const wait = () => {
      const last = events[events.length - 1];
      if (last?.serverTime >= startedAt && events.length > 1) return resolve(last);
      if (Date.now() > until) return reject(new Error(`no pushed overview (${events.length} events)`));
      setTimeout(wait, 50);
    };
    wait();
  });
  assert.ok(seen.serverTime >= startedAt, JSON.stringify(seen));
  const before = events.length;
  assert.equal((await justify(rep, id)).status, 200);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(events.length, before, 'a duplicate justification re-broadcast the overview');
  socket.close();
});

test('a re-captured GPS fix on retry is the same justification, not a second one', async () => {
  // The sheet used to decide "same attempt?" by comparing the freshly captured fix with the one
  // it sent. A real retry re-reads the phone's position, so latitude/accuracy differ by metres
  // and the phone opened a new ID — the second row the whole identity was added to prevent.
  // Only the reason the engineer typed identifies the attempt.
  const rep = await makeRep('idle-regps');
  const id = randomUUID();
  const first = await justify(rep, id);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const moved = await client.post('/api/shifts/idle').set(auth(rep.token))
    .send({ id, reason: 'انتظار عميل في المزرعة', location: { lat: 31.2004, lng: 29.9001, accuracy: 14 }, deviceId: rep.device });
  // The record already exists under the typed reason: the office keeps one «سكون» for one stop.
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.duplicate, true);
  assert.equal(rows(rep.id), 1);
  // A genuinely different reason is a different record, and must not be claimed under the old ID.
  const rewritten = await justify(rep, id, 'عطل في السيارة على الطريق الزراعي');
  assert.equal(rewritten.status, 409, JSON.stringify(rewritten.body));
  assert.equal(rows(rep.id), 1);
});
