import type { Express, RequestHandler } from 'express';
import { z } from 'zod';
import type { Store } from './db.js';
import { isPushToken, sendPush } from './push.js';
import { sendWebPush, webPushConfigured, type WebSubscription } from './webPush.js';

/**
 * Notifications: the phone registers a token, and the office tells the rep something happened.
 *
 * A push token belongs to one account and one device, and the device must be the one the shift was
 * started from. That rule is not bureaucracy — a shared phone in the field can otherwise receive
 * another person's customer names — so the checks live here, together with the sending.
 *
 * `notifyUser` is exported because the rest of the office API raises events (an invoice, a reviewed
 * report, an account change) and should not each own a copy of «send, then forget the dead tokens».
 */
export function createNotifier(store: Store) {
  return function notifyUser(userId: string, title: string, body: string, data: Record<string, unknown>): void {
    const tokens = store.all('SELECT token FROM push_tokens WHERE user_id=?', userId) as Array<{ token: string }>;
    // The browser subscription is read here, beside the phone tokens, on purpose: one send
    // point, one cleanup for dead endpoints, no second notification system to reason about.
    const subscriptions = store.all('SELECT endpoint, p256dh, auth FROM web_push_subscriptions WHERE user_id=?', userId) as WebSubscription[];
    if (!tokens.length && !subscriptions.length) return;
    if (tokens.length) void sendPush(tokens.map(row => ({ to: String(row.token), title, body, data }))).then(result => {
      try {
        for (const token of result.invalid) store.run('DELETE FROM push_tokens WHERE token=?', token);
        if (result.failed) console.warn(`[push] ${result.failed} notification(s) were not accepted; token records remain registered for future events.`);
      } catch (error) { console.error('[push] could not update push-token state:', error); }
    }).catch(error => console.error('[push] send failed without affecting the saved operation:', error));
    if (subscriptions.length) void sendWebPush(subscriptions, { title, body, data }).then(result => {
      try {
        for (const endpoint of result.invalid) store.run('DELETE FROM web_push_subscriptions WHERE user_id=? AND endpoint=?', userId, endpoint);
        if (result.failed) console.warn(`[web-push] ${result.failed} notification(s) were not accepted; subscriptions remain for future events.`);
      } catch (error) { console.error('[web-push] could not update subscription state:', error); }
    }).catch(error => console.error('[web-push] send failed without affecting the saved operation:', error));
  };
}

export type PushDeps = {
  store: Store;
  /** Rep-only authentication: notifications are a field feature today. */
  repOnly: RequestHandler;
  /** Ten registrations an hour per account is plenty; more is a phone in a retry loop. */
  registrationLimiter: RequestHandler;
};

export function mountPushRoutes(app: Express, deps: PushDeps): void {
  const { store } = deps;
  const pushTokenSchema = z.object({
    token: z.string().trim().min(20).max(256).refine(isPushToken, 'Expo push token غير صالح.'),
    platform: z.enum(['ios', 'android']),
    deviceId: z.string().trim().min(3).max(120),
  }).strict();
  const pushTokenDeleteSchema = z.object({ deviceId: z.string().trim().min(3).max(120) }).strict();

  app.get('/api/push/status', deps.repOnly, (_req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ enabled: !!store.get('SELECT 1 FROM push_tokens WHERE user_id=? LIMIT 1', res.locals.user.id) });
  });
  app.post('/api/push/token', deps.repOnly, deps.registrationLimiter, (req, res) => {
    const parsed = pushTokenSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'رمز الإشعارات أو بيانات الجهاز غير صالحة.' }); return; }
    const user = res.locals.user;
    const boundDevice = String(user.device_id || '').trim();
    if (!boundDevice) {
      res.status(409).json({ error: 'ابدأ يوم عمل من هذا الهاتف مرة واحدة قبل تفعيل إشعارات المراجعة.', code: 'DEVICE_NOT_BOUND' }); return;
    }
    if (parsed.data.deviceId !== boundDevice) {
      res.status(403).json({ error: 'رمز الإشعارات صادر من هاتف غير مرتبط بالحساب.', code: 'DEVICE_MISMATCH' }); return;
    }
    const owner = store.get('SELECT user_id, device_id FROM push_tokens WHERE token=?', parsed.data.token) as { user_id: string; device_id: string } | undefined;
    if (owner && (owner.user_id !== user.id || owner.device_id !== parsed.data.deviceId)) {
      res.status(409).json({ error: 'رمز الإشعارات مرتبط بحساب أو جهاز آخر.', code: 'PUSH_TOKEN_IN_USE' }); return;
    }
    const now = Date.now();
    store.run(`INSERT INTO push_tokens(token,user_id,platform,device_id,created_at,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(user_id,device_id) DO UPDATE SET token=excluded.token, platform=excluded.platform, updated_at=excluded.updated_at`,
    parsed.data.token, user.id, parsed.data.platform, parsed.data.deviceId, now, now);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ ok: true });
  });
  app.delete('/api/push/token', deps.repOnly, (req, res) => {
    const parsed = pushTokenDeleteSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'معرّف الجهاز غير صالح.' }); return; }
    store.run('DELETE FROM push_tokens WHERE user_id=? AND device_id=?', res.locals.user.id, parsed.data.deviceId);
    res.json({ ok: true });
  });
}

export type WebPushDeps = {
  store: Store;
  /** Managers only: the browser is the office's screen, not the field's. */
  adminOnly: RequestHandler;
  /** The same budget as token registration; a retry loop is a retry loop whatever it registers. */
  registrationLimiter: RequestHandler;
  /** From config; empty means the feature is off and the button stays hidden. */
  publicKey: string;
};

/**
 * The office half of notifications: subscribe, unsubscribe, and a test button. Gated on the VAPID
 * pair being configured — an unconfigured server answers with a reason instead of a silent 200 the
 * browser would treat as a working subscription.
 */
export function mountWebPushRoutes(app: Express, deps: WebPushDeps): void {
  const { store } = deps;
  const subscribeSchema = z.object({
    endpoint: z.string().trim().min(20).max(512).refine(value => /^https:\/\//.test(value), 'عنوان الإشعار غير صالح.'),
    p256dh: z.string().trim().regex(/^[A-Za-z0-9_-]{80,120}$/, 'مفتاح الاشتراك غير صالح.'),
    auth: z.string().trim().regex(/^[A-Za-z0-9_-]{20,60}$/, 'مفتاح التحقق غير صالح.'),
  }).strict();
  // Endpoint is optional on purpose: with one, only that browser leaves; without one, the
  // browser has nothing local left to unsubscribe (site data cleared, permission revoked) and
  // «turn it off» must still work — so the account's whole channel closes instead of the
  // button sticking on a row the client can no longer name.
  const endpointSchema = z.object({ endpoint: z.string().trim().min(20).max(512).optional() }).strict();
  const notConfigured = (res: Parameters<RequestHandler>[1]) => {
    res.status(409).json({ error: 'إشعارات المتصفح غير مفعّلة على السيرفر.', code: 'WEB_PUSH_NOT_CONFIGURED' });
  };

  app.get('/api/push/web/status', deps.adminOnly, (_req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const configured = webPushConfigured();
    const subscribed = !!store.get('SELECT 1 FROM web_push_subscriptions WHERE user_id=? LIMIT 1', res.locals.user.id);
    res.json({ configured, subscribed, ...(configured ? { publicKey: deps.publicKey } : {}) });
  });

  app.post('/api/push/web/subscribe', deps.adminOnly, deps.registrationLimiter, (req, res) => {
    if (!webPushConfigured()) { notConfigured(res); return; }
    const parsed = subscribeSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'بيانات اشتراك الإشعارات غير صالحة.' }); return; }
    const now = Date.now();
    store.run(`INSERT INTO web_push_subscriptions(user_id,endpoint,p256dh,auth,created_at) VALUES (?,?,?,?,?)
      ON CONFLICT(user_id,endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth`,
    res.locals.user.id, parsed.data.endpoint, parsed.data.p256dh, parsed.data.auth, now);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ ok: true });
  });

  app.post('/api/push/web/unsubscribe', deps.adminOnly, (req, res) => {
    const parsed = endpointSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'عنوان الاشتراك غير صالح.' }); return; }
    if (parsed.data.endpoint) store.run('DELETE FROM web_push_subscriptions WHERE user_id=? AND endpoint=?', res.locals.user.id, parsed.data.endpoint);
    else store.run('DELETE FROM web_push_subscriptions WHERE user_id=?', res.locals.user.id);
    res.json({ ok: true });
  });

  /** The manager proves the channel himself instead of trusting that the first order will carry. */
  app.post('/api/push/web/test', deps.adminOnly, async (_req, res) => {
    if (!webPushConfigured()) { notConfigured(res); return; }
    const subscriptions = store.all('SELECT endpoint, p256dh, auth FROM web_push_subscriptions WHERE user_id=?', res.locals.user.id) as WebSubscription[];
    if (!subscriptions.length) { res.status(409).json({ error: 'فعّل إشعارات المتصفح من الشريط أولًا.', code: 'WEB_PUSH_NOT_SUBSCRIBED' }); return; }
    const result = await sendWebPush(subscriptions, {
      title: 'إشعار تجريبي من الهلب جروب',
      body: 'إشعارات المتصفح مفعّلة — هتوصل للمدير أول ما تيجي طلبية.',
      data: { type: 'test' },
    });
    if (result.invalid.length) {
      try { for (const endpoint of result.invalid) store.run('DELETE FROM web_push_subscriptions WHERE user_id=? AND endpoint=?', res.locals.user.id, endpoint); } catch { /* next test re-registers */ }
    }
    res.json({ ok: result.delivered > 0, delivered: result.delivered, failed: result.failed });
  });
}
