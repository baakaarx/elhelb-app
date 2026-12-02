import type { Express, RequestHandler } from 'express';
import { z } from 'zod';
import type { Store } from './db.js';
import { isPushToken, sendPush } from './push.js';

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
    if (!tokens.length) return;
    void sendPush(tokens.map(row => ({ to: String(row.token), title, body, data }))).then(result => {
      try {
        for (const token of result.invalid) store.run('DELETE FROM push_tokens WHERE token=?', token);
        if (result.failed) console.warn(`[push] ${result.failed} notification(s) were not accepted; token records remain registered for future events.`);
      } catch (error) { console.error('[push] could not update push-token state:', error); }
    }).catch(error => console.error('[push] send failed without affecting the saved operation:', error));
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
      res.status(409).json({ error: 'ابدأ وردية من هذا الهاتف مرة واحدة قبل تفعيل إشعارات المراجعة.', code: 'DEVICE_NOT_BOUND' }); return;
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
