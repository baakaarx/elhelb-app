import type { Express, RequestHandler } from 'express';
import { z } from 'zod';
import type { Store } from './db.js';
import { clearSessionCookies } from './auth.js';
import { deleteAccountPage, privacyPage } from './privacy.js';
import type { Config } from './config.js';

/**
 * Account lifecycle: the two public pages the stores require, and erasure from inside the app.
 *
 * Split out of `app.ts` because these routes answer a different question from the rest of the office
 * API — how a person leaves the product — and because the deletion path has enough rules of its own
 * (the last manager, the audit trail that outlives the account) to be readable on its own.
 *
 * The caller supplies the small pieces that belong to the running server: the socket registry, the
 * cache invalidators, and shift closing. Passing them in keeps this module free of the socket server
 * and of the dashboard caches, so it can be reasoned about — and tested — without either.
 */
export type AccountDeps = {
  store: Store;
  config: Config;
  auth: RequestHandler;
  endShift: (userId: string) => void;
  disconnectUser: (userId: string) => void;
  invalidateDistanceForUser: (userId: string) => void;
  refreshCaches: () => void;
};

/** The web link Google Play asks for under Data safety: it must open without the app or a login. */
export function mountAccountRoutes(app: Express, deps: AccountDeps): void {
  const { store, config } = deps;

  app.get('/privacy', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=600');
    res.type('html').send(privacyPage(config));
  });

  // It has to say exactly what is erased, in plain words, on a page that needs no account.
  app.get('/delete-account', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=600');
    res.type('html').send(deleteAccountPage(config));
  });

  // The stores require a real in-app deletion path, not an email address. The typed email is the
  // confirmation step: it cannot be triggered by a stray tap or a replayed request.
  const deleteAccountSchema = z.object({
    confirm: z.literal(true),
    email: z.email().max(254).transform(value => value.toLowerCase().trim()),
  }).strict();

  app.delete('/api/me', deps.auth, (req, res) => {
    const parsed = deleteAccountSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'أكّد الحذف بكتابة بريد حسابك.', code: 'CONFIRM_REQUIRED' }); return; }
    const user = res.locals.user;
    if (parsed.data.email !== String(user.email).toLowerCase()) {
      res.status(422).json({ error: 'البريد المكتوب لا يطابق بريد الحساب.', code: 'EMAIL_MISMATCH' }); return;
    }
    const fullAdmins = () => Number(store.get("SELECT COUNT(*) AS c FROM users WHERE role='admin' AND active=1 AND access_scope='full'")?.c || 0);
    // Deleting the only manager would leave an installation nobody can administer.
    if (user.role === 'admin' && fullAdmins() <= 1) {
      res.status(409).json({ error: 'هذا آخر حساب مدير. أضف مديرًا آخر أو احذف الحساب من قاعدة البيانات على السيرفر.', code: 'LAST_ADMIN' }); return;
    }
    const snapshot = { id: user.id, role: user.role };
    // One transaction: a half-deleted account (sessions gone, rows left behind) is worse than
    // none, and SQLite does not support nesting them.
    let lastAdmin = false;
    store.transaction(() => {
      // Recheck inside the write lock: two full admins can otherwise delete one another's last
      // available administrator between the preflight count and the deletion.
      const current = store.get('SELECT role,active,access_scope FROM users WHERE id=?', user.id);
      if (current?.role === 'admin' && current.active && current.access_scope === 'full' && fullAdmins() <= 1) { lastAdmin = true; return; }
      deps.endShift(user.id);
      store.run('DELETE FROM sessions WHERE user_id=?', user.id);
      // The company order and its author name remain; the account and field data are erased.
      if (user.role === 'rep') store.run('UPDATE orders SET rep_name_snapshot=? WHERE user_id=?', user.name, user.id);
      store.run('DELETE FROM users WHERE id=?', user.id);
      // The audit trail outlives the account on purpose: it records that the deletion happened
      // without keeping anything that identifies the person beyond a short opaque prefix.
      store.run('INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES (?,?,?,?)',
        `deleted:${String(snapshot.id).slice(0, 8)}`, 'account.delete', Date.now(), JSON.stringify({ role: snapshot.role }));
    });
    if (lastAdmin) { res.status(409).json({ error: 'هذا آخر حساب مدير. أضف مديرًا آخر أو احذف الحساب من قاعدة البيانات على السيرفر.', code: 'LAST_ADMIN' }); return; }
    deps.disconnectUser(snapshot.id);
    clearSessionCookies(req, res);
    deps.invalidateDistanceForUser(snapshot.id);
    deps.refreshCaches();
    res.json({ ok: true });
  });
}
