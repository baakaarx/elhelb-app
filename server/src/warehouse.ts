import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Store } from './db.js';
import { hashPassword, verifyPassword } from './auth.js';
import { MIN_ADMIN_PASSWORD_LENGTH } from './config.js';

const name = z.string().trim().min(2).max(120);
const id = z.string().trim().min(1).max(64);

/** حساب المكتب مدير كامل — إدارة حسابات المكتب فقط. (كان هنا راوتر مخازن؛ أُزيل مع الميزة.) */
export function createStaffRouter(store: Store, disconnectUser: (id: string) => void) {
  const router = Router();
  /**
   * Who may see the account list, and who may change it.
   *
   * `access_scope` is stored, but until now every admin — a sales clerk included — could list
   * every account, and `PATCH /:id` let any of them set another admin's password with no proof
   * of identity. One leaked clerk password was therefore a full takeover of the owner's account,
   * which the review reproduced end to end. The oldest active full-scope account is treated as
   * the owner: it alone manages accounts, and it alone can hand the role on.
   */
  const ownerOf = () => String(store.get("SELECT id FROM users WHERE role='admin' AND active=1 AND access_scope='full' ORDER BY created_at,rowid LIMIT 1")?.id ?? '');
  const isOwner = (userId: string) => ownerOf() === userId;
  router.get('/', (_req, res) => {
    const userId = String(res.locals.user.id), owner = isOwner(userId);
    const staff = owner
      ? store.all("SELECT id,name,email,access_scope AS accessScope,active,created_at AS createdAt FROM users WHERE role='admin' ORDER BY created_at DESC")
      : store.all("SELECT id,name,email,access_scope AS accessScope,active,created_at AS createdAt FROM users WHERE id=?", userId);
    res.json({ staff: staff.map(u => ({ ...u, active: !!u.active })), minimumPasswordLength: MIN_ADMIN_PASSWORD_LENGTH, canManage: owner });
  });
  router.post('/', (req,res) => {
    if (!isOwner(String(res.locals.user.id))) { res.status(403).json({ error:'إدارة الحسابات لصاحب الحساب الأساسي فقط.', code:'NOT_OWNER' }); return; }
    const parsed = z.object({ name, email:z.email().trim().toLowerCase(), password:z.string().min(MIN_ADMIN_PASSWORD_LENGTH).max(200), accessScope:z.literal('full').optional() }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error:`اكتب الاسم والبريد وكلمة مرور من ${MIN_ADMIN_PASSWORD_LENGTH} حرفًا على الأقل.` }); return; }
    const u = parsed.data;
    if (store.get('SELECT id FROM users WHERE email=?', u.email)) { res.status(409).json({ error:'البريد مستخدم بالفعل.' }); return; }
    const userId = randomUUID(), passwordHash = hashPassword(u.password);
    let emailTaken = false;
    store.transaction(() => {
      if (store.get('SELECT id FROM users WHERE email=?', u.email)) { emailTaken = true; return; }
      store.run("INSERT INTO users(id,name,email,password_hash,role,access_scope,created_at) VALUES (?,?,?,?,'admin','full',?)", userId,u.name,u.email,passwordHash,Date.now());
      store.audit(res.locals.user.id,'staff.create',{ userId,accessScope:'full' });
    });
    if (emailTaken) { res.status(409).json({ error:'البريد مستخدم بالفعل.' }); return; }
    res.status(201).json({ user:{ id:userId,name:u.name,email:u.email,accessScope:'full' } });
  });
  router.patch('/:id', (req,res) => {
    const actor = String(res.locals.user.id);
    if (!isOwner(actor)) { res.status(403).json({ error:'إدارة الحسابات لصاحب الحساب الأساسي فقط.', code:'NOT_OWNER' }); return; }
    const target = store.get("SELECT id,name,role,access_scope,active FROM users WHERE id=? AND role='admin'", String(req.params.id));
    if (!target) { res.status(404).json({ error:'الحساب غير موجود.' }); return; }
    const parsed = z.object({ active:z.boolean().optional(), password:z.string().min(MIN_ADMIN_PASSWORD_LENGTH).max(200).optional(), currentPassword:z.string().max(200).optional() }).strict().safeParse(req.body);
    if (!parsed.success || !Object.keys(parsed.data).length) { res.status(400).json({ error:'بيانات الحساب غير صحيحة.' }); return; }
    // A stolen session, or an unlocked laptop, must not be enough to take the account over: even
    // the owner proves the password he is signed in with. Local passwords are the only factor
    // that works for every deployment; an OAuth-only account has none to ask for, so it is let
    // through on its session — the provider already answered who it is.
    const actorRow = store.get('SELECT password_hash AS hash,oauth_provider AS provider FROM users WHERE id=?', actor)!;
    const hasLocalPassword = !String(actorRow.hash || '').startsWith('oauth:');
    if (parsed.data.password !== undefined && hasLocalPassword) {
      const given = typeof parsed.data.currentPassword === 'string' ? parsed.data.currentPassword : '';
      if (!given || !verifyPassword(given, String(actorRow.hash))) {
        res.status(403).json({ error:'اكتب كلمة المرور الحالية لحسابك قبل تغيير كلمة مرور أي حساب.', code:'CURRENT_PASSWORD_REQUIRED' }); return;
      }
    }
    if (parsed.data.active === false && target.id === res.locals.user.id) { res.status(409).json({error:'ما ينفعش توقف حسابك الحالي.'}); return; }
    if (parsed.data.active === false && target.active && target.access_scope === 'full' && Number(store.get("SELECT COUNT(*) AS c FROM users WHERE role='admin' AND access_scope='full' AND active=1")?.c || 0) <= 1) { res.status(409).json({error:'لازم يفضل حساب مبيعات أو مدير شغّال.'}); return; }
    let lastAdmin = false, missing = false;
    store.transaction(() => {
      const locked = store.get("SELECT active,access_scope FROM users WHERE id=? AND role='admin'", target.id);
      if (!locked) { missing = true; return; }
      if (parsed.data.active === false && locked.active && locked.access_scope === 'full'
          && Number(store.get("SELECT COUNT(*) AS c FROM users WHERE role='admin' AND access_scope='full' AND active=1")?.c || 0) <= 1) { lastAdmin = true; return; }
      if (parsed.data.active !== undefined) store.run('UPDATE users SET active=? WHERE id=?',Number(parsed.data.active),target.id);
      if (parsed.data.password !== undefined) store.run('UPDATE users SET password_hash=? WHERE id=?',hashPassword(parsed.data.password),target.id);
      if (parsed.data.active === false || parsed.data.password !== undefined) store.run('DELETE FROM sessions WHERE user_id=?',target.id);
      store.audit(res.locals.user.id,'staff.update',{userId:target.id,fields:Object.keys(parsed.data).filter(key => key !== 'currentPassword')});
    });
    if (missing) { res.status(404).json({error:'الحساب غير موجود.'}); return; }
    if (lastAdmin) { res.status(409).json({error:'لازم يفضل حساب مبيعات أو مدير شغّال.'}); return; }
    if (parsed.data.active === false || parsed.data.password !== undefined) disconnectUser(String(target.id));
    res.json({ ok:true });
  });
  return router;
}
