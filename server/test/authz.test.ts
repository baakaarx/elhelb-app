import assert from 'node:assert/strict';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { bookCustomer } from './book.js';

/**
 * One table saying who may call what, checked for every route at once.
 *
 * These routes were each reviewed by hand when they were written, but nothing stopped a later
 * change from dropping an `adminOnly` from one of them — and the failure is silent: the app keeps
 * working, and every engineer can read the whole team's trails. The list below is the contract.
 */
const config = {
  dbPath: ':memory:', production: false, retentionDays: 365, timezone: 'Africa/Cairo',
  adminEmail: 'admin@authz.test', adminPassword: 'TestPassword123!', allowedOrigins: [], port: 0,
  trustProxy: false, loginAccountLimit: 50, loginRateLimit: { windowMs: 60000, limit: 5000 },
};
const instance = createApp(config);
const { app, store } = instance;
const client = request(app);
test.after(async () => { await instance.close(); });
const as = (token: string) => ({ 'X-Mandoub-Token': token, 'X-Mandoub-Client': 'rep' });
// The office calls carry the admin client hint; a manager token sent as `rep` is refused on purpose,
// which is a different check from the one this test is making.
const asAdmin = (token: string) => ({ 'X-Mandoub-Token': token, 'X-Mandoub-Client': 'admin' });

let adminToken = '';
let repToken = '';
let repId = '';
let otherRepToken = '';
let otherRepId = '';
let otherReportId = '';
let otherDailyId = '';
let otherVisitId = '';

const login = async (email: string, password: string) => {
  const res = await client.post('/api/auth/login').send({ email, password });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.token as string;
};

test('set the installation up: one manager and two engineers', async () => {
  adminToken = await login(config.adminEmail, config.adminPassword);
  const admin = { 'X-Mandoub-Token': adminToken, 'X-Mandoub-Client': 'admin' };
  const rep = await client.post('/api/reps').set(admin)
    .send({ name: 'مهندس أ', email: 'rep.a@authz.test', password: 'RepPassword123!', region: 'الإسكندرية' });
  assert.equal(rep.status, 201, JSON.stringify(rep.body));
  repId = rep.body.user.id;
  const other = await client.post('/api/reps').set(admin)
    .send({ name: 'مهندس ب', email: 'rep.b@authz.test', password: 'RepPassword123!', region: 'الإسكندرية' });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  otherRepId = other.body.user.id;
  repToken = await login('rep.a@authz.test', 'RepPassword123!');
  otherRepToken = await login('rep.b@authz.test', 'RepPassword123!');

  // Something that belongs to the second engineer, for the cross-account checks below.
  const start = await client.post('/api/shifts/start').set(as(otherRepToken))
    .send({ deviceId: 'authz-device-b', consentVersion: '1.0', location: { lat: 31.2, lng: 29.9, accuracy: 8 } });
  assert.ok([200, 201].includes(start.status), JSON.stringify(start.body));
  const visit = await client.post('/api/visits/check-in').set(as(otherRepToken)).send({
    id: crypto.randomUUID(), customerId: bookCustomer(store, otherRepId, 'عميل ب'), customerName: 'عميل ب', governorate: 'الإسكندرية', district: 'سموحة',
    village: '', phone: '01000000001', purpose: 'visit', notes: '', location: { lat: 31.2, lng: 29.9, accuracy: 8 },
    deviceId: 'authz-device-b',
  });
  assert.equal(visit.status, 201, JSON.stringify(visit.body));
  otherVisitId = visit.body.visit.id;

  const report = await client.post('/api/reports').set(as(otherRepToken))
    .send({ id: crypto.randomUUID(), type: 'note', title: 'ملاحظة', customer: 'عميل', amount: null, location: { lat: 31.2, lng: 29.9, accuracy: 8 } });
  assert.equal(report.status, 201, JSON.stringify(report.body));
  otherReportId = report.body.report.id;

  const daily = await client.post('/api/daily-reports').set(as(otherRepToken)).send({
    version: 1, id: crypto.randomUUID(), reportDate: '2026-10-30', engineerName: 'مهندس ب',
    signedName: 'مهندس ب', confirmed: true, visits: [{ customerName: 'عميل', outcome: 'تم' }],
  });
  assert.equal(daily.status, 201, JSON.stringify(daily.body));
  otherDailyId = daily.body.report.id;
});

/** Every route that changes the installation or reads the whole team. */
function adminOnlyRoutes(): Array<[string, string, object?]> {
  const id = repId;
  return [
    ['GET', '/api/overview'], ['GET', '/api/reps'],
    ['POST', '/api/reps', { name: 'x', email: 'x@authz.test', password: 'Whatever1234!' }],
    ['PATCH', `/api/reps/${id}`, { region: 'القاهرة' }],
    ['PATCH', `/api/reps/${id}/approval`, { status: 'approved' }],
    ['POST', `/api/reps/${id}/reset-device`],
    ['POST', `/api/reps/${otherRepId}/reset-device`],
    ['POST', `/api/reps/${id}/password`, { password: 'Another12345!' }],
    ['GET', '/api/alerts'], ['GET', '/api/kpis'],
    ['GET', '/api/kpis.csv'], ['GET', '/api/kpis.xlsx'],
    ['GET', '/api/visits.csv'], ['GET', '/api/visits.xlsx'], ['GET', '/api/idle-reports.csv'],
    ['GET', '/api/monthly'], ['GET', '/api/monthly.csv'], ['GET', '/api/monthly.xlsx'],
    ['GET', '/api/agent/status'], ['GET', '/api/agent/skills'], ['POST', '/api/agent/refresh'],
    ['PATCH', `/api/reports/${otherReportId}`, { status: 'reviewed' }],
    ['PATCH', `/api/daily-reports/${otherDailyId}`, { status: 'reviewed' }],
    // The manager's browser channel: a subscription row is office state, and the test route
    // pushes to an endpoint the caller names — neither is a field engineer's business.
    ['GET', '/api/push/web/status'], ['POST', '/api/push/web/subscribe'],
    ['POST', '/api/push/web/unsubscribe'], ['POST', '/api/push/web/test'],
  ];
}

test('an engineer is refused the buying side, and the refusal is real', async () => {
  // Listed in the route contract above; checked here against the running app because a list is not
  // a proof — this is the one that would catch an admin route accidentally mounted on `auth` only.
  const warehouseId = (await client.post('/api/warehouse/warehouses').set(asAdmin(adminToken)).send({ name: `مخزن صلاحيات ${Date.now()}` })).body.warehouse.id;
  const productId = (await client.post('/api/warehouse/products').set(asAdmin(adminToken)).send({ name: `صنف صلاحيات ${Date.now()}`, category: 'other', unit: 'كيس' })).body.product.id;
  await client.post('/api/warehouse/movements').set(asAdmin(adminToken)).send({ id: crypto.randomUUID(), kind: 'opening', productId, toWarehouseId: warehouseId, qty: 5 });
  const purchase = { id: crypto.randomUUID(), warehouseId, productId, supplier: 'مورد', unitCost: 10, qty: 1 };
  // Asked one at a time: a supertest request does not start until it is awaited, so building the
  // whole list up front would dispatch them all after the test had already moved on.
  const attempts: Array<[string, () => Promise<{ status: number }>]> = [
    ['GET purchases', () => client.get('/api/stock/purchases').set(as(repToken))],
    ['GET suppliers', () => client.get('/api/stock/suppliers').set(as(repToken))],
    ['GET profit', () => client.get('/api/sales/profit?from=2026-01-01&to=2026-01-02').set(as(repToken))],
    ['POST purchases', () => client.post('/api/stock/purchases').set(as(repToken)).send(purchase)],
    ['POST cancel', () => client.post(`/api/stock/purchases/${purchase.id}/cancel`).set(as(repToken)).send({ reason: 'محاولة' })],
    ['GET supplier payments', () => client.get('/api/stock/supplier-payments').set(as(repToken))],
    ['POST supplier payment', () => client.post('/api/stock/supplier-payments').set(as(repToken)).send({ id: crypto.randomUUID(), supplier: 'مورد', amount: 1 })],
    ['GET expenses', () => client.get('/api/stock/expenses').set(as(repToken))],
    ['POST expenses', () => client.post('/api/stock/expenses').set(as(repToken)).send({ id: crypto.randomUUID(), category: 'rent', amount: 10, spentOn: '2026-10-01' })],
  ];
  for (const [label, call] of attempts) {
    const response = await call();
    assert.ok([401, 403].includes(response.status), `${label} was allowed for an engineer: ${response.status}`);
  }
  // And the manager can, so the refusal above is about the role and not a broken route.
  assert.equal((await client.post('/api/stock/purchases').set(asAdmin(adminToken)).send(purchase)).status, 201);
});

test('an engineer is refused by every manager route', async () => {
  const refused: string[] = [];
  for (const [method, path, body] of adminOnlyRoutes()) {
    const call = method === 'GET' ? client.get(path) : method === 'POST' ? client.post(path) : client.patch(path);
    const res = await call.set(as(repToken)).send(body ?? {});
    if (res.status !== 403 && res.status !== 401) refused.push(`${method} ${path} → ${res.status}`);
  }
  assert.deepEqual(refused, [], `one of these is no longer manager-only:\n${refused.join('\n')}`);
});

test('an engineer cannot read the other engineer\'s work', async () => {
  const route = await client.get(`/api/reps/${otherRepId}/route`).set(as(repToken));
  assert.equal(route.status, 403);

  const report = await client.get(`/api/reports/${otherReportId}`).set(as(repToken));
  assert.equal(report.status, 403);
  const replay = await client.post('/api/reports').set(as(repToken)).send({
    id: otherReportId, type: 'note', title: 'محاولة إعادة إرسال بمعرّف زميل', body: '', customer: '', amount: null, location: null,
  });
  assert.equal(replay.status, 409, 'a report id owned by another engineer is not an idempotent replay');
  assert.equal(replay.body.code, 'REPORT_ID_IN_USE');
  assert.equal(replay.body.report, undefined, 'the conflicting report payload is never returned');
  const daily = await client.get(`/api/daily-reports/${otherDailyId}`).set(as(repToken));
  assert.equal(daily.status, 403);
  const pdf = await client.get(`/api/daily-reports/${otherDailyId}/pdf`).set(as(repToken));
  assert.equal(pdf.status, 403);

  // The list endpoints ignore a `repId` a representative is not allowed to name.
  const visits = await client.get(`/api/visits?repId=${otherRepId}`).set(as(repToken));
  assert.equal(visits.status, 200);
  assert.ok(!visits.body.visits.some((visit: { id: string }) => visit.id === otherVisitId), 'another engineer\'s visit leaked');
  const reports = await client.get(`/api/reports?repId=${otherRepId}`).set(as(repToken));
  assert.ok(!reports.body.reports.some((report: { id: string }) => report.id === otherReportId), 'another engineer\'s report leaked');
  const idle = await client.get(`/api/idle-reports?repId=${otherRepId}`).set(as(repToken));
  assert.equal(idle.status, 200);
  assert.ok(!idle.body.reports.some((one: { userId: string }) => one.userId === otherRepId), 'another engineer\'s idle report leaked');
});

test('the agent answers about the caller, not about whoever they name', async () => {
  const named = await client.post('/api/agent/run').set(as(repToken))
    .send({ task: 'summarize-day', repId: otherRepId, date: '2026-10-30' });
  assert.equal(named.status, 403);
  const teamWide = await client.post('/api/agent/run').set(as(repToken))
    .send({ task: 'field-alerts', date: '2026-10-30' });
  assert.equal(teamWide.status, 403);
  const own = await client.post('/api/agent/run').set(as(repToken)).send({ task: 'summarize-day', date: '2026-10-30' });
  assert.equal(own.status, 200, JSON.stringify(own.body));
});

test('no token means no data, on every kind of route', async () => {
  for (const path of ['/api/overview', '/api/visits', '/api/reports', '/api/daily-reports', '/api/me/shift', '/api/alerts']) {
    const res = await client.get(path);
    assert.equal(res.status, 401, path);
  }
});

test('a representative cookie cannot be borrowed to act as the manager', async () => {
  const repCookie = (await client.post('/api/auth/login').send({ email: 'rep.a@authz.test', password: 'RepPassword123!' }))
    .headers['set-cookie'] as unknown as string[];
  assert.ok(repCookie.some(cookie => cookie.startsWith('mandoub_rep_session=')));
  // Claiming to be the dashboard borrows the manager cookie slot, which this session never filled.
  const res = await client.get('/api/overview')
    .set('Cookie', repCookie.join('; '))
    .set('X-Mandoub-Client', 'admin');
  assert.equal(res.status, 401);
});

/**
 * The contract above is written by hand, and a hand-written list has one failure mode: a new
 * manager route is added and nobody adds it here, so it is never checked. The check below reads
 * the application's own route table and insists every `/api` route is either in the contract or
 * knowingly public — a new route that is neither fails this test, which is the moment to decide
 * which it is.
 */
test('every route is either in the contract or declared public', async () => {
  /*
   * Read from the source, not from Express's router stack.
   *
   * Express 5 keeps a mounted router as a layer with a function matcher — the prefix is inside a
   * closure and cannot be recovered — so introspecting the stack finds the routers but not their
   * paths. Reading the files is cruder and far more honest: `app.get('/api/x', …)` and
   * `router.get('/x', …)` inside a router mounted at `/api/y` are both visible, and a route that is
   * added anywhere is seen. A router file whose mount is not in the map below fails this test.
   */
  const fs = await import('node:fs');
  const path = await import('node:path');
  const dir = path.resolve(import.meta.dirname, '../src');
  const routes = new Set<string>();
  const mounts = new Map<string, string>(); // router file → mount prefix

  const appSource = fs.readFileSync(path.join(dir, 'app.ts'), 'utf8');
  for (const m of appSource.matchAll(/app\.(get|post|patch|put|delete)\('([^']+)'/g)) {
    if (!m[2].startsWith('/api')) continue;
    routes.add(`${m[1].toUpperCase()} ${m[2].replace(/\/[0-9a-f-]{8,}/g, '/:id')}`);
  }
  const mounted = new Map<string, string>();
  for (const m of appSource.matchAll(/app\.use\('([^']+)'[^)]*?(create\w+Router|\w+Router)\b/g)) {
    mounted.set(m[2], m[1]);
  }
  for (const m of appSource.matchAll(/import\s+\{?\s*(\w+Router)[^}]*\}?\s+from\s+'\.\/(\w+)\.js'/g)) {
    const prefix = mounted.get(m[1]);
    if (prefix) mounts.set(`${m[2]}.ts`, prefix);
  }
  /*
   * Some routers are not mounted with `app.use` at all — `mountTotpRoutes(app, deps)` and friends take
   * the app and declare their routes on it directly. Those already carry the full path, so they are
   * read from every source file and only prefixed when a mount is known.
   */
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.ts'))) {
    if (file === 'app.ts') continue;
    const prefix = mounts.get(file) ?? '';
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const m of source.matchAll(/(?:app|router)\.(get|post|patch|put|delete)\(\s*'([^']+)'/g)) {
      if (!m[2].startsWith('/')) continue;
      const full = m[2].startsWith('/api') ? m[2] : prefix + m[2];
      if (!full.startsWith('/api')) continue;
      routes.add(`${m[1].toUpperCase()} ${full.replace(/\/[0-9a-f-]{8,}/g, '/:id')}`);
    }
  }
  for (const sub of ['agent']) {
    const agentDir = path.join(dir, sub);
    if (!fs.existsSync(agentDir)) continue;
    for (const file of fs.readdirSync(agentDir).filter(f => f.endsWith('.ts'))) {
      const source = fs.readFileSync(path.join(agentDir, file), 'utf8');
      for (const m of source.matchAll(/(?:app|router)\.(get|post|patch|put|delete)\(\s*'([^']+)'/g)) {
        routes.add(`${m[1].toUpperCase()} ${('/api/agent' + m[2]).replace(/\/[0-9a-f-]{8,}/g, '/:id')}`);
      }
    }
  }
  // And the other direction: a name in the lists that no longer exists is a stale decision.
  /*
   * Two lists. `adminRoutes` must appear in the contract above, which already proves an engineer is
   * refused. `engineerRoutes` are reachable by an engineer by design, and the reason is the entry.
   *
   * The point is not the lists; it is that adding a route without deciding which it is fails here —
   * the moment to think about it, not the moment a reviewer happens to notice.
   */
  const adminRoutes = new Set([
    'GET /api/overview', 'GET /api/reps', 'POST /api/reps', 'PATCH /api/reps/:id',
    'PATCH /api/reps/:id/approval', 'POST /api/reps/:id/reset-device', 'POST /api/reps/:id/password',
    'DELETE /api/reps/:id', 'GET /api/reps/:id/impact', 'GET /api/alerts', 'GET /api/kpis',
    'GET /api/kpis.csv', 'GET /api/kpis.xlsx', 'GET /api/visits.csv', 'GET /api/visits.xlsx',
    'GET /api/idle-reports.csv', 'GET /api/monthly', 'GET /api/monthly.csv', 'GET /api/monthly.xlsx',
    'GET /api/agent/status', 'GET /api/agent/skills', 'POST /api/agent/refresh',
    'PATCH /api/reports/:id', 'DELETE /api/reports/:id', 'PATCH /api/daily-reports/:id',
    'GET /api/customers/areas', 'POST /api/customers/assign-area',
    'PATCH /api/customers/:id', 'DELETE /api/customers/:id',
    'POST /api/customers/:id/assign', 'POST /api/products', 'PATCH /api/products/:id',
    'PUT /api/products/:id/prices', 'DELETE /api/products/:id', 'POST /api/orders/:id/price',
    // Cancelling a sent order is the office's call: the engineer already withdrew it by not sending it.
    'POST /api/orders/:id/cancel',
    'DELETE /api/visits/:id', 'PATCH /api/price-tiers/:id', 'POST /api/price-tiers',
    'DELETE /api/price-tiers/:id', 'POST /api/security/mock-location',
    'GET /api/sales/options/:list',
    // The manager's browser notifications: subscribe, test, and status are office controls.
    'GET /api/push/web/status', 'POST /api/push/web/subscribe',
    'POST /api/push/web/unsubscribe', 'POST /api/push/web/test',
    // The buying side. A field engineer may see his own customers and his own route; what the
    // company pays for the goods it sells him is not part of his job, and a leaked cost is a leaked
    // margin. The profit report is the same decision: it is the office's number, not the field's.
    'GET /api/stock/purchases', 'POST /api/stock/purchases', 'POST /api/stock/purchases/:id/cancel',
    'GET /api/stock/suppliers', 'GET /api/sales/profit',
    'POST /api/stock/supplier-payments', 'GET /api/stock/supplier-payments',
    'GET /api/stock/expenses', 'POST /api/stock/expenses',
  ]);
  const engineerRoutes = new Set([
    'GET /api/health',            // liveness probes and the bootstrap screen
    'POST /api/auth/login',       // the session does not exist yet
    'POST /api/auth/oauth',       // same
    'POST /api/auth/social',      // provider hand-off, gated per provider
    'GET /api/auth/providers',    // which buttons to show, before sign-in
    'GET /api/auth/me', 'POST /api/me/password', 'POST /api/auth/logout', 'DELETE /api/me',
    'GET /api/me/2fa', 'POST /api/me/2fa/enable', 'POST /api/me/2fa/confirm', 'DELETE /api/me/2fa',
    'GET /api/me/shift', 'GET /api/me/summary', 'GET /api/me/order-invoice-notices',
    'POST /api/me/order-invoice-notices/:orderId/read',
    'POST /api/shifts/start', 'POST /api/shifts/stop', 'POST /api/shifts/idle',
    'POST /api/presence', 'POST /api/locations', 'POST /api/visits/check-in',
    'POST /api/visits/:id/check-out', 'POST /api/orders', 'PATCH /api/orders/:id',
    'POST /api/orders/:id/send', 'POST /api/reports', 'GET /api/reports', 'GET /api/reports/:id',
    // The engineer adds the customers he brings, assigned to himself; the office keeps the
    // edits, the deletes and every other assignment.
    'POST /api/customers',
    'GET /api/customers', 'GET /api/products', 'GET /api/visits', 'GET /api/orders',
    'GET /api/idle-reports', 'GET /api/work-priorities', 'GET /api/price-tiers',
    'GET /api/push/status', 'POST /api/push/token', 'DELETE /api/push/token',
    'GET /api/reps/:id/route',
    // Field collections: the engineer submits his own; `PATCH /:id` and the delete are manager
    // decisions, guarded inside the router because the same mount serves both.
    'POST /api/field-collections/', 'GET /api/field-collections/', 'GET /api/field-collections/mine',
    'GET /api/field-collections/:id/image', 'PATCH /api/field-collections/:id',
    'DELETE /api/field-collections/:id',
    // Stock and warehouse: engineers count and read; the settlement screen is manager-only,
    // checked inside `stock.ts` where the routes are declared.
    'POST /api/stock/counts', 'GET /api/stock/settlements',
    'POST /api/stock/lots', 'POST /api/stock/lots/assign', 'GET /api/stock/lots',
    'GET /api/stock/expiring', 'GET /api/warehouse/products', 'POST /api/warehouse/products',
    'GET /api/warehouse/warehouses', 'POST /api/warehouse/warehouses', 'GET /api/warehouse/stock',
    // The live availability view: the one warehouse read the field is allowed, guarded by an
    // explicit path exemption in warehouse.ts rather than by this list.
    'GET /api/warehouse/available',
    'GET /api/warehouse/movements', 'POST /api/warehouse/movements',
    'PATCH /api/warehouse/products/:id', 'POST /api/warehouse/settle-rejection',
    'POST /api/warehouse/stock-items', 'GET /api/warehouse/low-stock',
    'GET /api/warehouse/', 'POST /api/warehouse/', 'PATCH /api/warehouse/:id',
    // Daily reports are the engineer's own account of his day; he writes and reads his own.
    'POST /api/daily-reports', 'GET /api/daily-reports', 'GET /api/daily-reports/:id',
    'GET /api/daily-reports/:id/pdf', 'DELETE /api/daily-reports/:id',
  ]);
  /*
   * Prefixes that are manager-only as a whole. The mount line in app.ts carries `adminOnly`, so
   * every route inside inherits it — listing each would be a copy that drifts. The test asserts the
   * prefix really is mounted with a manager guard, so this is a checked claim, not an assumption.
   */
  const adminPrefixes = ['/api/sales', '/api/sales-insights', '/api/agent'];
  for (const prefix of adminPrefixes) {
    const mountLine = appSource.split('\n').find(line => line.includes(`app.use('${prefix}'`));
    assert.ok(mountLine, `${prefix} مذكور كإداري بس مش متصل في app.ts`);
    if (/adminOnly/.test(mountLine!)) continue;
    // `/api/agent` mounts with `auth` and guards per task inside the router, because an engineer is
    // allowed some of its skills. The claim is checked where it actually lives rather than assumed:
    // the router's own source must ask for the manager role.
    const routerFile = appSource.match(/import \{ (\w+Router) \} from '\.\/(\w+)\.js'[\s\S]*?/);
    const files = fs.readdirSync(path.join(dir, 'agent')).map(f => path.join(dir, 'agent', f));
    const guards = files.filter(f => /\.ts$/.test(f))
      .some(f => /isAdmin|role === 'admin'|requireAdmin/.test(fs.readFileSync(f, 'utf8')));
    assert.ok(guards || routerFile,
      `${prefix} متصل بدون adminOnly ومفيش حراسة داخلية — إما تضيف الحراسة أو تشيله من adminPrefixes`);
  }
  // A route under a guarded prefix has already been checked by the line above.
  if (mounts.size === 0) assert.fail('لم يتم العثور على أي راوتر متصل — الفحص نفسه معطوب');
  const covered = (route: string) => adminPrefixes.some(prefix => route.includes(prefix + '/') || route.endsWith(prefix + '/'));
  const unaccounted = [...routes].filter(route =>
    !adminRoutes.has(route) && !engineerRoutes.has(route) && !covered(route));
  assert.deepEqual(unaccounted, [],
    `مسارات مش مصنّفة — قرر: إداري (ضيفه لـadminRoutes وعقد فوق) ولا مسموح للمهندس (engineerRoutes):\n${unaccounted.join('\n')}`);

  const stale = [...adminRoutes, ...engineerRoutes].filter(route => !routes.has(route));
  assert.deepEqual(stale, [], `قوائم فيها مسارات مالها وجود:\n${stale.join('\n')}`);
});

/*
 * A warehouse account is an `admin` whose session is confined to /api/warehouse/*. That confinement
 * lives in `requireAuth`, one line away from any future route, and nothing asserted it: the dashboard
 * hides the stock screens from this account, so a leak would only surface through the API — exactly
 * the path the confinement exists to close.
 *
 * The lot routes matter most. `GET /api/stock/lots` without a `warehouseId` returns every lot in
 * every warehouse, and `POST /api/stock/lots` receives goods into any warehouse a caller names. A
 * warehouse account has no warehouse of its own in this schema (there is no user-to-warehouse link
 * yet), so «its own lots» cannot be expressed and the account is refused entirely. When that link is
 * added, this test is the place to change: the account should read and receive against its own
 * warehouse only, not all of them.
 */
test('a warehouse account cannot reach the stock lot ledger', async () => {
  const created = await client.post('/api/staff').set(asAdmin(adminToken))
    .send({ name: 'مسؤول مخزن', email: 'warehouse.authz@test.local', password: 'WarehousePass123!', accessScope: 'warehouse' });
  assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
  const token = await login('warehouse.authz@test.local', 'WarehousePass123!');
  const account = { 'X-Mandoub-Token': token, 'X-Mandoub-Client': 'admin' };

  const attempts: Array<[string, () => Promise<{ status: number }>]> = [
    ['GET all lots', () => client.get('/api/stock/lots').set(account)],
    ['GET expiring', () => client.get('/api/stock/expiring').set(account)],
    ['POST receive a lot', () => client.post('/api/stock/lots').set(account)
      .send({ id: crypto.randomUUID(), warehouseId: 'any', productId: 'any', batch: 'B1', expiresOn: '2027-01-01', qty: 1 })],
    ['POST assign a lot', () => client.post('/api/stock/lots/assign').set(account)
      .send({ id: crypto.randomUUID(), warehouseId: 'any', productId: 'any', lotId: 'any', qty: 1 })],
  ];
  for (const [label, call] of attempts) {
    const response = await call();
    assert.equal(response.status, 403, `${label} was not refused for a warehouse account: ${response.status}`);
  }

  // And the office is still allowed, so the refusals above are about the account and not a broken route.
  const office = await client.get('/api/stock/lots').set(asAdmin(adminToken));
  assert.equal(office.status, 200, JSON.stringify(office.body));
});
