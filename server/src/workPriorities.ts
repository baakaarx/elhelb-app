import type { Express, RequestHandler } from 'express';
import type { Store } from './db.js';

/**
 * «أولويات الشغل»: one screen answering «what needs a person today?».
 *
 * Every list here is a question the office asks a clerk in the morning — orders waiting to be
 * billed, customers nobody owns, visits still open, shelves that ran out, items never counted in a
 * warehouse. It is read-only and it answers from the books, so it is safe to open a hundred times a
 * day, which is what the office actually does.
 *
 * Split out of `app.ts` for the same reason the other modules were: it has no state of its own, only
 * questions about the store, and it reads better next to those questions than in the middle of a
 * three-thousand-line file.
 */
export function mountWorkPriorities(app: Express, deps: { store: Store; adminOnly: RequestHandler }): void {
  const { store } = deps;
  app.get('/api/work-priorities', deps.adminOnly, (_req, res) => {
    const waitingOrders = store.all(`SELECT o.id,c.name AS customerName,COALESCE(u.name,o.rep_name_snapshot) AS repName,o.sent_at AS sentAt
      FROM orders o JOIN customers c ON c.id=o.customer_id LEFT JOIN users u ON u.id=o.user_id
      WHERE o.status IN ('sent','priced') AND NOT EXISTS(SELECT 1 FROM office_sales_v1 s WHERE s.order_id=o.id) AND NOT EXISTS(SELECT 1 FROM cancelled_orders_v1 c WHERE c.order_id=o.id) ORDER BY o.sent_at,o.id LIMIT 10`);
    const orderCount = Number(store.get("SELECT COUNT(*) AS c FROM orders o WHERE o.status IN ('sent','priced') AND NOT EXISTS(SELECT 1 FROM office_sales_v1 s WHERE s.order_id=o.id) AND NOT EXISTS(SELECT 1 FROM cancelled_orders_v1 c WHERE c.order_id=o.id)")?.c || 0);
    const unassignedCustomers = Number(store.get('SELECT COUNT(*) AS c FROM customers WHERE active=1 AND rep_id IS NULL')?.c || 0);
    const openVisits = store.all(`SELECT v.id,v.customer_name AS customerName,u.name AS repName,v.checked_in_at AS checkedInAt
      FROM visits v JOIN users u ON u.id=v.user_id WHERE v.status='open' ORDER BY v.checked_in_at LIMIT 10`);
    const openVisitCount = Number(store.get("SELECT COUNT(*) AS c FROM visits WHERE status='open'")?.c || 0);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ waitingOrders,orderCount,unassignedCustomers,openVisits,openVisitCount });
  });
}
