import type { Express, RequestHandler } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Store } from './db.js';

/**
 * «أنواع الأسعار»: wholesale, half-wholesale, retail.
 *
 * The tiers themselves are trivial; the rules around them are not. A tier that still holds prices
 * cannot be deleted (that would erase the prices under it), and the last active tier cannot be
 * stopped or deleted (the order form would have no column to fill). Both are refusals with a reason,
 * which is why they live together rather than scattered through the catalogue routes.
 */
export type PriceTierDeps = {
  store: Store;
  adminOnly: RequestHandler;
  /** The shared gate error the catalogue uses; passed in so both places answer identically. */
  gateError: (statusCode: number, message: string, code?: string) => Error & { customerGate: boolean; statusCode: number; code?: string };
  sendGateError: (error: unknown, res: import('express').Response) => boolean;
};

export function mountPriceTiers(app: Express, deps: PriceTierDeps): void {
  const { store, adminOnly, gateError: customerGateError, sendGateError: sendCustomerGateError } = deps;
  const tierSelect = `SELECT t.*,
      (SELECT COUNT(*) FROM product_prices pp WHERE pp.tier_id=t.id) AS priced,
      (SELECT COUNT(*) FROM customers c WHERE c.price_tier_id=t.id) AS customers
    FROM price_tiers t`;
  const asTier = (row: Record<string, any>) => ({
    id: row.id, name: row.name, position: Number(row.position), active: !!row.active,
    priced: Number(row.priced || 0), customers: Number(row.customers || 0),
  });
  const tierFields = z.object({
    name: z.string().trim().min(2, 'اكتب اسم نوع السعر — «جملة»، «نصف جملة»، «تجزئة»…').max(60),
    position: z.number().int().min(0).max(99).optional(),
  });

  app.get('/api/price-tiers', adminOnly, (_req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ tiers: (store.all(`${tierSelect} ORDER BY t.active DESC, t.position, t.name COLLATE NOCASE`) as Array<Record<string, any>>).map(row => asTier(row)) });
  });

  app.post('/api/price-tiers', adminOnly, (req, res) => {
    const parsed = tierFields.strict().safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'اسم نوع السعر مطلوب.' }); return; }
    const name = parsed.data.name.trim(), id = randomUUID();
    try {
      store.transaction(() => {
        if (store.get('SELECT id FROM price_tiers WHERE name COLLATE NOCASE=?', name)) throw customerGateError(409, `«${name}» موجود في قائمة الأنواع بالفعل.`, 'TIER_EXISTS');
        const top = Number(store.get('SELECT COALESCE(MAX(position), -1) AS m FROM price_tiers')?.m ?? -1);
        store.run('INSERT INTO price_tiers(id,name,position,created_at,updated_at) VALUES (?,?,?,?,?)', id, name, parsed.data.position ?? top + 1, Date.now(), Date.now());
        store.audit(res.locals.user.id, 'tier.create', { tierId: id, name });
      });
    } catch (error) { if (sendCustomerGateError(error,res)) return; throw error; }
    res.status(201).json({ tier: asTier(store.get(`${tierSelect} WHERE t.id=?`, id)!) });
  });

  app.patch('/api/price-tiers/:id', adminOnly, (req, res) => {
    const parsed = tierFields.partial().extend({ active: z.boolean().optional() }).strict().safeParse(req.body ?? {});
    if (!parsed.success || Object.keys(parsed.data).length === 0) {
      res.status(400).json({ error: parsed.success ? 'مفيش حاجة تتغير.' : parsed.error.issues[0]?.message || 'بيانات غير صحيحة.' }); return;
    }
    const id = String(req.params.id), data = parsed.data;
    try {
      store.transaction(() => {
        const current = store.get('SELECT * FROM price_tiers WHERE id=?', id);
        if (!current) throw customerGateError(404, 'نوع السعر غير موجود.');
        const name = data.name === undefined ? current.name : data.name.trim();
        if (name !== current.name && store.get('SELECT id FROM price_tiers WHERE name COLLATE NOCASE=? AND id<>?', name, id)) throw customerGateError(409, `«${name}» موجود بالفعل كنوع تاني في القائمة.`, 'TIER_EXISTS');
        if (data.active === false && current.active && !Number(store.get('SELECT COUNT(*) AS c FROM price_tiers WHERE active=1 AND id<>?', id)?.c || 0)) throw customerGateError(409, 'ده نوع السعر الوحيد الشغال — الوقف بيسيب القائمة من غير عمود. اعمل واحد تاني الأول.', 'LAST_TIER');
        store.run('UPDATE price_tiers SET name=?, position=?, active=?, updated_at=? WHERE id=?', name, data.position ?? current.position, data.active === undefined ? current.active : Number(data.active), Date.now(), id);
        store.audit(res.locals.user.id, 'tier.update', { tierId: id, fields: Object.keys(data) });
      });
    } catch (error) { if (sendCustomerGateError(error,res)) return; throw error; }
    res.json({ tier: asTier(store.get(`${tierSelect} WHERE t.id=?`, id)!) });
  });

  app.delete('/api/price-tiers/:id', adminOnly, (req, res) => {
    const id = String(req.params.id); let unquoted = 0;
    try {
      store.transaction(() => {
        const current = store.get('SELECT * FROM price_tiers WHERE id=?', id);
        if (!current) throw customerGateError(404, 'نوع السعر غير موجود.');
        const priced = Number(store.get('SELECT COUNT(*) AS c FROM product_prices WHERE tier_id=?', id)?.c || 0);
        if (priced) throw customerGateError(409, `${priced} صنف ليه سعر تحت «${current.name}» — الحذف يمسح الأسعار دي. وقّف النوع بدل الحذف.`, 'TIER_HAS_PRICES');
        if (current.active && !Number(store.get('SELECT COUNT(*) AS c FROM price_tiers WHERE active=1 AND id<>?', id)?.c || 0)) throw customerGateError(409, 'ده نوع السعر الوحيد الشغال — اعمل نوع تاني قبل الحذف.', 'LAST_TIER');
        unquoted = Number(store.get('SELECT COUNT(*) AS c FROM customers WHERE price_tier_id=?', id)?.c || 0);
        store.run('DELETE FROM price_tiers WHERE id=?', id);
        store.audit(res.locals.user.id, 'tier.delete', { name: current.name, unquoted });
      });
    } catch (error) { if (sendCustomerGateError(error,res)) return; throw error; }
    res.json({ ok: true, unquoted });
  });
}
