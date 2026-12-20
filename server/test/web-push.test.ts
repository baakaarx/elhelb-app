import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import webpush from 'web-push';
import request from 'supertest';

import { createApp } from '../src/app.js';
import { configureWebPush, setWebPushSender, sendWebPush } from '../src/webPush.js';

/**
 * The manager's browser channel, end to end: real VAPID keys so the routes take the configured
 * path, and the network replaced by the seam so the assertions see the exact message instead of
 * waiting on a push service. The two send points of an order are exercised through the real HTTP
 * routes — the noticeId and `sent` guards live there and must not be tested around.
 */
const vapid = webpush.generateVAPIDKeys();
const config = {
  dbPath: ':memory:', production: false, retentionDays: 365, timezone: 'Africa/Cairo',
  adminEmail: 'admin@webpush.test', adminPassword: 'TestPassword123!', allowedOrigins: [], port: 0,
  trustProxy: false, loginAccountLimit: 50, loginRateLimit: { windowMs: 60000, limit: 5000 },
  apiRateLimit: { windowMs: 60000, limit: 5000 },
  privacyContact: 'office@webpush.test',
  vapidPublicKey: vapid.publicKey, vapidPrivateKey: vapid.privateKey,
};
const instance = createApp(config);
const client = request(instance.app);
test.after(async () => { setWebPushSender(null); await instance.close(); });
const headers = (token: string, role: 'admin' | 'rep') => ({ 'X-Mandoub-Token': token, 'X-Mandoub-Client': role });

// Shapes the subscribe schema insists on: a real P-256 DH key is 88 base64url characters and a
// real auth secret 24; the lengths here are what the browser would actually hand over.
const p256dh = 'A'.repeat(88);
const authSecret = 'b'.repeat(32);

async function login(email: string, password: string) {
  const result = await client.post('/api/auth/login').send({ email, password });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.token as string;
}

async function addRep(adminToken: string, name: string, email: string) {
  const result = await client.post('/api/reps').set(headers(adminToken, 'admin'))
    .send({ region: 'منطقة اختبار', name, email, password: 'RepPassword123!' });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body.user.id as string;
}

type Sent = { endpoint: string; title: string; body: string; data: Record<string, unknown> };
/** Replaces the network; the seam receives one subscription and the JSON payload string. */
function capture() {
  const sent: Sent[] = [];
  setWebPushSender(async (subscription, payload) => {
    const message = JSON.parse(payload) as { title: string; body: string; data?: Record<string, unknown> };
    sent.push({ endpoint: subscription.endpoint, title: message.title, body: message.body, data: message.data ?? {} });
    return { statusCode: 200 };
  });
  return sent;
}
/** notifyUser fires the browser send without awaiting it, so a settled request is not yet a delivered one. */
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('the manager subscribes once, tests the channel, and can leave it', async () => {
  assert.equal((await client.get('/api/push/web/status')).status, 401, 'anonymous sees nothing');
  const adminToken = await login(config.adminEmail, config.adminPassword);
  const admin = headers(adminToken, 'admin');

  let status = await client.get('/api/push/web/status').set(admin);
  assert.equal(status.status, 200);
  assert.deepEqual(
    { configured: status.body.configured, subscribed: status.body.subscribed, publicKey: status.body.publicKey },
    { configured: true, subscribed: false, publicKey: vapid.publicKey },
  );

  const sent = capture();
  const endpoint = 'https://push.example/manager-desk';
  const subscribed = await client.post('/api/push/web/subscribe').set(admin)
    .send({ endpoint, p256dh, auth: authSecret });
  assert.equal(subscribed.status, 200, JSON.stringify(subscribed.body));
  assert.equal(subscribed.body.ok, true);

  status = await client.get('/api/push/web/status').set(admin);
  assert.equal(status.body.subscribed, true);

  // Pressing subscribe again for the same endpoint — a double click, a reopened tab — upserts
  // the one row instead of stacking a second delivery of every future order.
  const again = await client.post('/api/push/web/subscribe').set(admin)
    .send({ endpoint, p256dh, auth: authSecret });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(Number(instance.store.get('SELECT COUNT(*) AS c FROM web_push_subscriptions')?.c), 1);

  const tested = await client.post('/api/push/web/test').set(admin);
  assert.equal(tested.status, 200, JSON.stringify(tested.body));
  assert.deepEqual({ ok: tested.body.ok, delivered: tested.body.delivered, failed: tested.body.failed },
    { ok: true, delivered: 1, failed: 0 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].endpoint, endpoint, 'the test goes to the current subscription only');
  assert.equal(sent[0].title, 'إشعار تجريبي من الهلب جروب');
  assert.ok(sent[0].body.includes('إشعارات المتصفح مفعّلة'), sent[0].body);

  const removed = await client.post('/api/push/web/unsubscribe').set(admin).send({ endpoint });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  status = await client.get('/api/push/web/status').set(admin);
  assert.equal(status.body.subscribed, false);
  assert.equal(Number(instance.store.get('SELECT COUNT(*) AS c FROM web_push_subscriptions')?.c), 0);
  // Leaving the channel is silent: nothing was pushed for the removal itself.
  assert.equal(sent.length, 1);

  // Drift: the browser has no local subscription left (site data was cleared), so it cannot
  // name an endpoint — «turn it off» must still work and close the account's channel instead
  // of the button sticking on a row the client can no longer reach.
  const resub = await client.post('/api/push/web/subscribe').set(admin)
    .send({ endpoint, p256dh, auth: authSecret });
  assert.equal(resub.status, 200, JSON.stringify(resub.body));
  const cleared = await client.post('/api/push/web/unsubscribe').set(admin).send({});
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(Number(instance.store.get('SELECT COUNT(*) AS c FROM web_push_subscriptions')?.c), 0,
    'no endpoint means every row for this account');
  assert.equal((await client.get('/api/push/web/status').set(admin)).body.subscribed, false);
});

test("the manager's channel refuses every other role", async () => {
  const adminToken = await login(config.adminEmail, config.adminPassword);
  await addRep(adminToken, 'مهندس اختبار', 'rep.webpush@webpush.test');
  const repToken = await login('rep.webpush@webpush.test', 'RepPassword123!');
  const rep = headers(repToken, 'rep');
  assert.equal((await client.get('/api/push/web/status').set(rep)).status, 403);
  assert.equal((await client.post('/api/push/web/subscribe').set(rep)
    .send({ endpoint: 'https://push.example/x', p256dh, auth: authSecret })).status, 403);
  assert.equal((await client.post('/api/push/web/unsubscribe').set(rep)
    .send({ endpoint: 'https://push.example/x' })).status, 403);
  assert.equal((await client.post('/api/push/web/test').set(rep)).status, 403);
});

test('a new order rings the manager browser; replays and drafts stay silent', async () => {
  const adminToken = await login(config.adminEmail, config.adminPassword);
  const admin = headers(adminToken, 'admin');
  const repId = await addRep(adminToken, 'مهندس أوّل', 'rep.order@webpush.test');
  const rep = headers(await login('rep.order@webpush.test', 'RepPassword123!'), 'rep');

  // Start from a known-empty channel: this test counts deliveries, and a row left by an
  // earlier test would silently become a second delivery of every order below.
  instance.store.run('DELETE FROM web_push_subscriptions');
  const sent = capture();
  const endpoint = 'https://push.example/order-desk';
  const subscribed = await client.post('/api/push/web/subscribe').set(admin)
    .send({ endpoint, p256dh, auth: authSecret });
  assert.equal(subscribed.status, 200, JSON.stringify(subscribed.body));

  const customer = await client.post('/api/customers').set(admin)
    .send({ name: 'مزرعة النور للاختبار', repId });
  assert.equal(customer.status, 201, JSON.stringify(customer.body));
  const customerId = customer.body.customer.id as string;

  const productId = randomUUID();
  instance.store.run(`INSERT INTO products(id,name,category,unit,unit_size,notes,active,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, productId, 'يوريا الاختبار', 'fertilizer', 'كيس', '٥٠ كجم', '', 1, Date.now(), Date.now());

  // Send point 1 — a fresh order from the field (POST /api/orders with send:true).
  const orderId = randomUUID();
  const created = await client.post('/api/orders').set(rep).send({
    id: orderId, customerId, send: true, recommendation: 'رشّ على الأرض قبل الحرّ',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  await settle();
  assert.equal(sent.length, 1, 'exactly one browser alert for one new order');
  assert.equal(sent[0].endpoint, endpoint);
  assert.equal(sent[0].title, 'طلبية جديدة من الميدان');
  assert.ok(sent[0].body.includes('مزرعة النور للاختبار'), sent[0].body);
  assert.ok(sent[0].body.includes('مهندس أوّل'), sent[0].body);
  assert.deepEqual(sent[0].data, { type: 'new_order', orderId });

  // The phone's durable retry replays the identical body: a duplicate is not a new order.
  const replay = await client.post('/api/orders').set(rep).send({
    id: orderId, customerId, send: true, recommendation: 'رشّ على الأرض قبل الحرّ',
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.duplicate, true);
  await settle();
  assert.equal(sent.length, 1, 'a replay must not ring the manager twice');

  // Send point 2 — a draft pressed to the queue (POST /api/orders/:id/send).
  const draftId = randomUUID();
  const draft = await client.post('/api/orders').set(rep).send({
    id: draftId, customerId, send: false, lines: [{ productId, qty: 3, notes: '' }],
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  await settle();
  assert.equal(sent.length, 1, 'a draft is not in the queue yet — no alert');

  const edited = await client.patch(`/api/orders/${draftId}`).set(rep).send({ notes: 'هنراجع السعر' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  await settle();
  assert.equal(sent.length, 1, 'an edit of a draft is not a new order either');

  const pressed = await client.post(`/api/orders/${draftId}/send`).set(rep).send({});
  assert.equal(pressed.status, 200, JSON.stringify(pressed.body));
  assert.equal(pressed.body.duplicate, false);
  await settle();
  assert.equal(sent.length, 2, 'pressing send on a draft is a new order for the office');
  assert.equal(sent[1].endpoint, endpoint);
  assert.equal(sent[1].title, 'طلبية جديدة من الميدان');
  assert.deepEqual(sent[1].data, { type: 'new_order', orderId: draftId });

  // Sending the same draft again finds it already in the queue and says so — silently.
  const pressedAgain = await client.post(`/api/orders/${draftId}/send`).set(rep).send({});
  assert.equal(pressedAgain.status, 200);
  assert.equal(pressedAgain.body.duplicate, true);
  await settle();
  assert.equal(sent.length, 2, 'a duplicate press is not a second alert');
});

test('a dead push network is a log line, never a failed request', async () => {
  const adminToken = await login(config.adminEmail, config.adminPassword);
  const admin = headers(adminToken, 'admin');
  // The test route pushes at every subscription this account holds; emptiness makes `failed: 1`
  // a statement about the network below rather than about whatever the earlier tests left.
  instance.store.run('DELETE FROM web_push_subscriptions');
  const endpoint = 'https://push.example/doomed';
  const subscribed = await client.post('/api/push/web/subscribe').set(admin)
    .send({ endpoint, p256dh, auth: authSecret });
  assert.equal(subscribed.status, 200, JSON.stringify(subscribed.body));
  setWebPushSender(async () => { throw new Error('push service unreachable'); });
  const tested = await client.post('/api/push/web/test').set(admin);
  assert.equal(tested.status, 200, JSON.stringify(tested.body));
  assert.deepEqual({ ok: tested.body.ok, delivered: tested.body.delivered, failed: tested.body.failed },
    { ok: false, delivered: 0, failed: 1 });
});

test('without VAPID keys the button never appears and subscribe is refused', async () => {
  const plain = createApp({ ...config, vapidPublicKey: '', vapidPrivateKey: '' });
  try {
    const plainClient = request(plain.app);
    const token = (await plainClient.post('/api/auth/login')
      .send({ email: config.adminEmail, password: config.adminPassword })).body.token as string;
    const admin = headers(token, 'admin');
    const status = await plainClient.get('/api/push/web/status').set(admin);
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.equal(status.body.configured, false, 'no keys, no button');
    assert.equal(status.body.publicKey, undefined);
    const subscribed = await plainClient.post('/api/push/web/subscribe').set(admin)
      .send({ endpoint: 'https://push.example/x', p256dh, auth: authSecret });
    assert.equal(subscribed.status, 409, JSON.stringify(subscribed.body));
    assert.equal(subscribed.body.code, 'WEB_PUSH_NOT_CONFIGURED', JSON.stringify(subscribed.body));
    const tested = await plainClient.post('/api/push/web/test').set(admin);
    assert.equal(tested.status, 409, JSON.stringify(tested.body));
  } finally {
    await plain.close();
    // This app reconfigured the module-level state; hand the keys back to the suite.
    configureWebPush(vapid.publicKey, vapid.privateKey, 'mailto:office@webpush.test');
  }
});

test('a message that cannot be serialised is dropped loudly, never thrown', async () => {
  // sendWebPush promises «never rejects»; JSON.stringify is the one line that could still
  // break it, and a rejection here would hang the notifying request instead of logging.
  const circular: Record<string, unknown> = { title: 'x', body: 'y' };
  circular.self = circular;
  const result = await sendWebPush(
    [{ endpoint: 'https://push.example/circular', p256dh: 'A'.repeat(88), auth: 'b'.repeat(32) }],
    { title: 'x', body: 'y', data: circular },
  );
  assert.deepEqual(result, { delivered: 0, invalid: [], failed: 0 }, 'nothing sent, nothing thrown');
});
