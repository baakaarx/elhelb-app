import type { Express, RequestHandler } from 'express';
import { z } from 'zod';
import type { Store } from './db.js';
import { consumeTotpCode, newTotpSecret, otpauthUrl } from './totp.js';
import { verifyPassword } from './auth.js';

/**
 * Two-factor authentication, turned on from inside the product.
 *
 * Before this the only way to have a second factor was for someone with access to the server to set
 * `ADMIN_TOTP_SECRET` and hand the same secret to every operator. A secret shared by an installation
 * is a secret everyone who reads the environment file holds, and it cannot be revoked for one person
 * without changing it for all of them. The secret now belongs to the account.
 *
 * Turning it on is two steps on purpose: `POST /enable` issues a secret and a QR URL, and nothing is
 * enforced until `POST /confirm` proves the person's authenticator produces the right code. A
 * half-configured factor that locks its owner out is worse than no factor.
 */
export type TotpDeps = { store: Store; auth: RequestHandler };

const ENFORCED = "totp_secret<>'' AND totp_confirmed_at IS NOT NULL";

export function mountTotpRoutes(app: Express, deps: TotpDeps): void {
  const { store } = deps;

  /** Whether this account is protected, for the security screen to show. */
  app.get('/api/me/2fa', deps.auth, (_req, res) => {
    // `on` is a reserved word in SQLite and is a syntax error as a bare alias; `enforced` is not.
    const user = store.get(`SELECT ${ENFORCED} AS enforced, totp_confirmed_at AS since FROM users WHERE id=?`, res.locals.user.id);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ enabled: !!user?.enforced, since: user?.since ?? null });
  });

  /**
   * Issue a fresh secret, unconfirmed. Asking twice replaces the first secret, which is what a person
   * whose phone died mid-setup needs; the password proves it is the owner and not a borrowed session.
   */
  app.post('/api/me/2fa/enable', deps.auth, (req, res) => {
    const parsed = z.object({ password: z.string().min(1).max(200) }).strict().safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'اكتب كلمة المرور الحالية لتأكيد التفعيل.', code: 'PASSWORD_REQUIRED' }); return; }
    const user = store.get('SELECT password_hash FROM users WHERE id=?', res.locals.user.id);
    if (!user || !verifyPassword(parsed.data.password, String(user.password_hash))) {
      res.status(403).json({ error: 'كلمة المرور الحالية غير صحيحة.', code: 'WRONG_PASSWORD' }); return;
    }
    const secret = newTotpSecret();
    // An unconfirmed secret is stored but not enforced: `totp_confirmed_at` stays null until proven.
    store.run('UPDATE users SET totp_secret=?, totp_confirmed_at=NULL WHERE id=?', secret, res.locals.user.id);
    store.audit(res.locals.user.id, 'auth.2fa.requested');
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(201).json({
      secret,
      // The URL is what the QR code encodes; `otpauthUrl` had no caller until this route existed.
      uri: otpauthUrl(secret, String(res.locals.user.email || ''), 'الهلب جروب'),
      instructions: 'امسح الكود بتطبيق المصادقة (Google Authenticator أو أي تطبيق TOTP)، وبعدها اكتب الرمز اللي هيظهر لتأكيد التفعيل.',
    });
  });

  /** Prove the authenticator works. Only now is the factor enforced at sign-in. */
  app.post('/api/me/2fa/confirm', deps.auth, (req, res) => {
    const parsed = z.object({ code: z.string().trim().min(6).max(8) }).strict().safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'اكتب الرمز المكوّن من ٦ أرقام.', code: 'CODE_REQUIRED' }); return; }
    const user = store.get('SELECT totp_secret FROM users WHERE id=?', res.locals.user.id);
    const secret = String(user?.totp_secret || '');
    if (!secret) { res.status(409).json({ error: 'ابدأ التفعيل الأول عشان يطلع لك كود المسح.', code: 'NOT_STARTED' }); return; }
    // The code is burned here too: otherwise confirming twice was allowed, and the same code could
    // then be used to sign in as well. One code, one action.
    const consumed = consumeTotpCode(store, res.locals.user.id, secret, parsed.data.code, {
      afterSuccess: () => {
        store.run('UPDATE users SET totp_confirmed_at=? WHERE id=?', Date.now(), res.locals.user.id);
        store.audit(res.locals.user.id, 'auth.2fa.enabled');
      },
    });
    if (consumed === 'invalid') { res.status(401).json({ error: 'الرمز غير صحيح أو انتهت صلاحيته — جرّب الرمز الحالي.', code: 'TOTP_INVALID' }); return; }
    if (consumed === 'replayed') { res.status(401).json({ error: 'الرمز ده استُخدم قبل كده — استنى الرمز اللي بعده.', code: 'TOTP_REPLAYED' }); return; }
    res.json({ ok: true, enabled: true });
  });

  /**
   * Turn it off. The password is required again, because otherwise a borrowed session is enough to
   * strip the account's second factor — which is the only thing a stolen session cannot survive.
   */
  app.delete('/api/me/2fa', deps.auth, (req, res) => {
    const parsed = z.object({ password: z.string().min(1).max(200) }).strict().safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'اكتب كلمة المرور الحالية لإيقاف المصادقة الثنائية.', code: 'PASSWORD_REQUIRED' }); return; }
    const user = store.get('SELECT password_hash FROM users WHERE id=?', res.locals.user.id);
    if (!user || !verifyPassword(parsed.data.password, String(user.password_hash))) {
      res.status(403).json({ error: 'كلمة المرور الحالية غير صحيحة.', code: 'WRONG_PASSWORD' }); return;
    }
    store.run("UPDATE users SET totp_secret='', totp_confirmed_at=NULL WHERE id=?", res.locals.user.id);
    store.audit(res.locals.user.id, 'auth.2fa.disabled');
    res.json({ ok: true, enabled: false });
  });
}
