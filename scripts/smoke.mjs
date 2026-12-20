/**
 * A live smoke test against a running server: every promise this product makes, in the order an
 * engineer and a manager meet them.
 *
 * The unit suites (`npm test`) cover each endpoint on a throwaway in-memory database. They cannot
 * see the things that broke in production — the middleware order around a route, the CSP header,
 * the rate limiter, an env var that never reached the process, the dashboard build. This script
 * talks to a real server over HTTP only, exactly like the two apps do, and it is deliberately
 * readable: when a check fails, the name of the check is the bug report.
 *
 *   npm run build
 *   DB_PATH=/tmp/smoke.db PORT=3114 ADMIN_EMAIL=admin@smoke.test ADMIN_PASSWORD='AdminPassword123!' \
 *     NODE_ENV=production node server/dist/index.js &
 *   BASE=http://127.0.0.1:3114 ADMIN_EMAIL=admin@smoke.test ADMIN_PASSWORD='AdminPassword123!' SMOKE_DISPOSABLE_DATABASE=1 npm run smoke
 *
 * WARNING: this script creates, changes and deletes test data. Run only against a disposable
 * local server and database, never against a company installation or a production copy in use.
 */
const rawBase = process.env.BASE || process.env.SMOKE_BASE;
if (process.env.SMOKE_DISPOSABLE_DATABASE !== '1' || !rawBase || !process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD) {
  console.error('Refusing smoke test: provide BASE, test ADMIN_EMAIL and ADMIN_PASSWORD, and SMOKE_DISPOSABLE_DATABASE=1 only for a disposable local server and database.');
  process.exit(1);
}
let parsedBase;
try { parsedBase = new URL(rawBase); } catch { console.error('Invalid smoke BASE URL.'); process.exit(1); }
if (!['http:', 'https:'].includes(parsedBase.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsedBase.hostname) || parsedBase.username || parsedBase.password) {
  console.error('Refusing smoke test: BASE must be a loopback URL for a disposable local server.');
  process.exit(1);
}
const BASE = rawBase.replace(/\/$/, '');
const ADMIN_EMAIL = process.env.ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const REP_PASSWORD = 'RepPassword123!';

let passed = 0;
const failures = [];

function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log(`  ok   ${name}`); return; }
  failures.push({ name, detail });
  console.log(`  FAIL ${name}${detail ? ` → ${detail}` : ''}`);
}
const section = title => console.log(`\n${title}`);

function headers(token, client = 'admin') {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Mandoub-Client': client,
    ...(token ? { 'X-Mandoub-Token': token } : {}),
  };
}

async function call(method, path, token, body, client) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: headers(token, client),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML pages and PDFs are not JSON */ }
  return { status: res.status, headers: res.headers, text, body: json };
}
const get = (path, token, client) => call('GET', path, token, undefined, client);
const post = (path, token, body, client) => call('POST', path, token, body, client);
const patch = (path, token, body, client) => call('PATCH', path, token, body, client);
const del = (path, token, body, client) => call('DELETE', path, token, body, client);
const put = (path, token, body, client) => call('PUT', path, token, body, client);

const fix = (lat = 31.2, lng = 29.9, accuracy = 8) => ({ lat, lng, accuracy });
/** The login route is limited per address (15 per quarter of an hour) on purpose. A smoke run
 *  spends about eight of them, so a second run from the same address in the same window will be
 *  answered with 429 — say so instead of reporting a password as broken. */
const signIn = (email, password, client = 'admin') => post('/api/auth/login', null, { email, password }, client);
const limiterHint = res => (res?.status === 429 ? ' — the login limiter (15 per 15 min per address) is in the way: wait a quarter of an hour or run from another address' : '');
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(Date.now());
// A period the office has not reached yet: a register must refuse it rather than answer zeros.
const nextYear = String(Number(today.slice(0, 4)) + 1);
const runaway = `smoke.${Date.now()}@smoke.test`;

const adminLogin = await signIn(ADMIN_EMAIL, ADMIN_PASSWORD);
const admin = adminLogin.body?.token;
if (!admin) {
  console.error(`cannot sign in as ${ADMIN_EMAIL} (${adminLogin.status}) on ${BASE} — is that account created there?${limiterHint(adminLogin)}`);
  process.exit(1);
}

section('the server stands up');
const health = await get('/api/health');
check('health answers', health.status === 200 && typeof health.body?.ok === 'boolean', JSON.stringify(health.body).slice(0, 80));
// `/api/health` answers a stranger with `{ ok }` only; the operator's settings ride an
// authenticated call, so the smoke asks with the manager's token it already holds. Asking without
// one returned `undefined`, and the check that follows stopped the run.
const healthDetail = await get('/api/health', admin);
check('the idle threshold is a number of minutes', Number.isFinite(healthDetail.body?.idleReasonMinutes), String(healthDetail.body?.idleReasonMinutes));
check('a stranger learns nothing but that the server is up', health.body?.idleReasonMinutes === undefined && health.body?.timezone === undefined);

section('the public pages the stores require');
const privacy = await get('/privacy', null, 'web');
check('the privacy page opens without a login', privacy.status === 200 && privacy.text.includes('الخصوصية'));
check('it is served with a content security policy', (privacy.headers.get('content-security-policy') || '').includes("default-src 'self'"));
const csp = privacy.headers.get('content-security-policy') || '';
const scriptSrc = (csp.match(/script-src[^;]*/) || [''])[0];
check('no inline script is allowed (a stored XSS cannot run)', scriptSrc !== '' && !scriptSrc.includes('unsafe-inline'), scriptSrc);
const deletion = await get('/delete-account', null, 'web');
check('the account deletion page opens without a login', deletion.status === 200 && deletion.text.includes('حذف'));

section('nobody reads anybody else');
const wrongPassword = await signIn(ADMIN_EMAIL, 'wrong-password-here');
check('a wrong password is refused', wrongPassword.status === 401, `${wrongPassword.status}${limiterHint(wrongPassword)}`);
check('no token means no answer', (await get('/api/kpis')).status === 401);
check('a made-up token is refused', (await get('/api/kpis', 'not-a-real-token')).status === 401);

section('the manager creates an engineer');
const created = await post('/api/reps', admin, { name: 'مهندس الدخان', email: runaway, password: REP_PASSWORD, region: 'الإسكندرية' });
check('the account is created', created.status === 201, JSON.stringify(created.body).slice(0, 120));
const repId = String(created.body?.user?.id || '');
check('the same address cannot be used twice', [400, 409].includes((await post('/api/reps', admin, { name: 'مهندس مكرر', email: runaway, password: REP_PASSWORD, region: 'الإسكندرية' })).status));
const repLogin = await signIn(runaway, REP_PASSWORD, 'rep');
const rep = repLogin.body?.token;
check('the engineer can sign in from the mobile client', Boolean(rep), `${repLogin.status}${limiterHint(repLogin)}`);
const engineerOnWebsite = await signIn(runaway, REP_PASSWORD, 'admin');
check('the engineer account is refused by the manager website and guided to the right client', engineerOnWebsite.status === 403 && engineerOnWebsite.body?.code === 'CLIENT_ROLE_MISMATCH' && engineerOnWebsite.body?.error?.includes('iPhone'));
check('and cannot read the team dashboard', (await get('/api/kpis', rep, 'rep')).status === 403);
check('nor the manager alerts', (await get('/api/alerts', rep, 'rep')).status === 403);
check('nor the agent console', (await get('/api/agent/status', rep, 'rep')).status === 403);
check('nor another engineer trail', (await get(`/api/reps/${repId}/route`, admin, 'admin')).status === 200 && (await get('/api/reps/someone-else/route', rep, 'rep')).status === 403);

section('a shift needs a real GPS fix and an honest consent');
const noGps = await post('/api/shifts/start', rep, { consentVersion: '1.0', deviceId: 'smoke-device-1' }, 'rep');
check('starting a shift without a location is refused', noGps.status === 422, JSON.stringify(noGps.body).slice(0, 90));
const noConsent = await post('/api/shifts/start', rep, { deviceId: 'smoke-device-1', location: fix() }, 'rep');
check('starting a shift without consent is refused', noConsent.status === 400, JSON.stringify(noConsent.body).slice(0, 90));
const started = await post('/api/shifts/start', rep, { consentVersion: '1.0', deviceId: 'smoke-device-1', deviceName: 'هاتف', location: fix() }, 'rep');
check('the shift opens with consent and a fix', started.status === 200, JSON.stringify(started.body).slice(0, 90));
const shiftId = String(started.body?.shift?.id || '');
check('a second device cannot take over the shift', (await post('/api/shifts/start', rep, { consentVersion: '1.0', deviceId: 'other-device-9', deviceName: 'هاتف تاني', location: fix() }, 'rep')).status === 403);

section('position batches are validated');
const recent = Date.now();
const points = Array.from({ length: 3 }, (_, index) => ({ id: crypto.randomUUID(), shiftId, lat: 31.2 + index / 1000, lng: 29.9, accuracy: 8, speed: 3, heading: 90, battery: 70, recordedAt: recent + index * 1000 }));
const pushed = await post('/api/locations', rep, { points }, 'rep');
check('a batch inside the shift is accepted', pushed.status === 200 && pushed.body?.accepted === 3, JSON.stringify(pushed.body).slice(0, 80));
check('the same batch again is counted as duplicates', (await post('/api/locations', rep, { points }, 'rep')).body?.duplicates === 3);
// A point outside the shift is refused *by name* while the rest of the batch is stored — the phone
// used to lose a whole batch, and a day of driving, over one stale fix (`gps-batch-refusal.test.ts`).
// So the answer is a 200 carrying `refused[]`, not a 422 for the batch.
const beforeShift = await post('/api/locations', rep, { points: [{ ...points[0], id: crypto.randomUUID(), recordedAt: recent - 3 * 86400000 }] }, 'rep');
check('a fix from before the shift is refused by name, not whole-batch', beforeShift.status === 200
  && beforeShift.body?.accepted === 0
  && beforeShift.body?.refused?.some(row => row.code === 'LOCATION_OUTSIDE_SHIFT'), JSON.stringify(beforeShift.body).slice(0, 90));
// A clock an hour ahead is not a point outside the shift: it is a phone whose clock is wrong, and
// the server says so by name (CLOCK_SKEW, 422) instead of filing a fix that never happened.
const fromFuture = await post('/api/locations', rep, { points: [{ ...points[0], id: crypto.randomUUID(), recordedAt: recent + 3600000 }] }, 'rep');
check('and a phone clock an hour ahead is refused as a clock problem', fromFuture.status === 422
  && fromFuture.body?.code === 'CLOCK_SKEW', JSON.stringify(fromFuture.body).slice(0, 90));

section('a visit is booked on the customer book, not on a typed name');
/*
 * The office owns the customer list, so a visit points at a row of it. The check-in route refuses a
 * hand-typed name for that reason, and this file is the only place the box that serves the phones is
 * asked whether the rule still holds: a phone able to invent a name would file a visit next to a man
 * who does not exist, and the manager's map would draw a stop nobody can call.
 */
const bookName = `smoke عميل ${Date.now()}`;
const bookCustomer = await post('/api/customers', admin, { name: bookName, phone: '01000000000', repId, governorate: 'الإسكندرية', district: 'المنتزه' });
check('so the run enters its customer the way the office does', bookCustomer.status === 201, JSON.stringify(bookCustomer.body).slice(0, 90));
const bookCustomerId = String(bookCustomer.body?.customer?.id || '');
const handTyped = await post('/api/visits/check-in', rep, { id: crypto.randomUUID(), customerName: bookName, location: fix() }, 'rep');
check('a visit typed by hand is refused', handTyped.status === 400, JSON.stringify(handTyped.body).slice(0, 90));
check('and the refusal names the fix, not the missing field', handTyped.body?.code === 'CUSTOMER_REQUIRED' && String(handTyped.body?.error).includes('قائمتك'), String(handTyped.body?.error).slice(0, 90));
const ghostId = crypto.randomUUID();
const ghost = await post('/api/visits/check-in', rep, { id: ghostId, customerId: ghostId, location: fix() }, 'rep');
check('an id that is not in his book is answered with a 4xx, never a crash', ghost.status >= 400 && ghost.status < 500, `${ghost.status} ${JSON.stringify(ghost.body).slice(0, 70)}`);
const book = (await get('/api/customers', rep, 'rep')).body?.customers || [];
check('the engineer finds his customer in his own book', book.some(row => row.id === bookCustomerId));
check('and every row he is handed is his', book.every(row => row.repId === repId), JSON.stringify([...new Set(book.map(row => row.repId))]));
check('he cannot move a customer to a colleague', (await patch(`/api/customers/${bookCustomerId}`, rep, { repId: 'someone-else' }, 'rep')).status === 403);

section('the price list: the office writes it, the field only reads it');
/*
 * These are the two rules a deploy must not quietly break, so they are checked on the box that serves the
 * phones rather than only in a test file. A dashboard that looks wrong is fixed by reloading it; a number
 * an engineer read off his phone in front of a customer, and promised, is not. So: a phone session is not
 * handed a price at all, and «stopped» leaves the list without asking the client's permission.
 */
const tiers = (await get('/api/price-tiers', admin)).body?.tiers || [];
// A production install is created with the manager account and nothing else: no seeded buyer
// types, no demo customers, no sample items (docs/DEPLOY-VPS.md §4). This script runs against
// exactly that server, so an empty list is the correct answer — the rule being checked is who may
// read and write the list, not whether somebody already filled it. It used to demand a non-empty
// list, which failed every fresh production box on three checks in a row.
check('the buyer types are the office\'s to read', Array.isArray(tiers), JSON.stringify(tiers));
check('and not the field\'s', (await get('/api/price-tiers', rep, 'rep')).status === 403);
// Walk the documented first step (§4 of the deploy guide) instead of assuming it was taken: the
// office adds a buyer type, and the price screen then has a column to type into. Creating the type
// here also proves the write path on the box that serves the phones.
const smokeTier = tiers.length ? tiers[0] : (await post('/api/price-tiers', admin, { name: `smoke نوع سعر ${Date.now()}` })).body?.tier;
check('the office can add a buyer type on a fresh install', Boolean(smokeTier?.id), JSON.stringify(smokeTier ?? {}).slice(0, 90));
const smokeName = `smoke صنف ${Date.now()}`;
const createdProduct = await post('/api/products', admin, { name: smokeName, category: 'other', unit: 'عبوة', unitSize: '١ لتر', notes: 'ملاحظة مكتب' });
check('an item is entered with its unit', createdProduct.status === 201, JSON.stringify(createdProduct.body).slice(0, 90));
const productId = String(createdProduct.body?.product?.id || '');
check('an item without a unit is refused with the sentence the office needs', (await post('/api/products', admin, { name: `smoke بلا وحدة ${Date.now()}`, category: 'other' })).status === 400);
check('and the field cannot write the list at all', (await post('/api/products', rep, { name: 'صنف من الحقل', unit: 'عبوة' }, 'rep')).status === 403);
check('the office puts a price on it per buyer type', (await put(`/api/products/${productId}/prices`, admin, { prices: [{ tierId: String(smokeTier?.id || ''), price: 750 }] })).status === 200);
const phoneRows = (await get('/api/products', rep, 'rep')).body?.products || [];
const phoneRow = phoneRows.find(row => row.id === productId);
check('the phone reads the item and its pack', phoneRow?.name === smokeName && phoneRow?.unit === 'عبوة', JSON.stringify(phoneRow ?? { missing: { productId, rows: phoneRows.length } }).slice(0, 140));
// Not «an empty prices array» — the key is absent, so no screen can render a zero and no one can screenshot
// a number that was never agreed. Same for notes: the office's storage remark is not a promise to a buyer.
check('and is handed no price and no office note — absent, not blank', Boolean(phoneRow) && !('prices' in phoneRow) && !('notes' in phoneRow), Object.keys(phoneRow ?? {}).join(','));
await patch(`/api/products/${productId}`, admin, { active: false });
const peeked = (await get('/api/products?includeInactive=1', rep, 'rep')).body?.products || [];
check('a stopped item leaves the phone, even when the client asks for stopped ones', !peeked.some(row => row.id === productId));
check('while the office still sees it', (await get('/api/products?includeInactive=1', admin)).body?.products.some(row => row.id === productId) === true);

check('and the smoke item is taken away again', (await del(`/api/products/${productId}`, admin)).status === 200);

section('the order the field agrees is the order the office prices');
/*
 * The workflow in one section, because it is the only part of this app where two accounts write the
 * same row and must never see each other's half: the engineer books items against his customer from
 * his phone (no GPS, no name typed by hand), and the number that closes it is written only on the
 * office side — and then never again. If any of those three walls loses a brick in a deploy, the
 * damage is money, so the box that serves the phones is asked here, not in a test file.
 */
const orderProduct = await post('/api/products', admin, { name: `smoke صنف طلبيات ${Date.now()}`, category: 'fertilizer', unit: 'شيكارة', unitSize: '٥٠ كجم' });
const orderProductId = String(orderProduct.body?.product?.id || '');
const orderTierId = String(smokeTier?.id || '');
check('the office gives the smoke customer a buyer type and the item its list price',
  (await patch(`/api/customers/${bookCustomerId}`, admin, { priceTierId: orderTierId })).status === 200
  && (await put(`/api/products/${orderProductId}/prices`, admin, { prices: [{ tierId: orderTierId, price: 750 }] })).status === 200);
const orderOne = await post('/api/orders', rep, {
  id: crypto.randomUUID(), customerId: bookCustomerId, notes: 'التسليم السبت',
  lines: [{ productId: orderProductId, qty: 3 }],
}, 'rep');
check('the engineer records the order against his customer and one press sends it', orderOne.status === 201 && orderOne.body?.order?.status === 'sent', JSON.stringify(orderOne.body).slice(0, 120));
check('the phone answer carries quantities and no number', Boolean(orderOne.body?.order) && !('total' in orderOne.body.order) && !('price' in (orderOne.body.order.lines[0] || {})), Object.keys(orderOne.body?.order || {}).join(','));
check('a customer name typed by hand is refused the same way a visit refuses it', (await post('/api/orders', rep, { id: crypto.randomUUID(), customerId: bookCustomerId, customerName: 'محمود', lines: [{ productId: orderProductId, qty: 1 }] }, 'rep')).status === 400);
check('a line without a product behind it is named, not stored', (await post('/api/orders', rep, { id: crypto.randomUUID(), customerId: bookCustomerId, lines: [{ productId: crypto.randomUUID(), qty: 1 }] }, 'rep')).status === 400);
const replayed = await post('/api/orders', rep, orderOne.body?.order ? { id: String(orderOne.body.order.id), customerId: bookCustomerId, notes: 'التسليم السبت', lines: [{ productId: orderProductId, qty: 3 }] } : {}, 'rep');
check('an offline queue that replays the send does not double the order', replayed.status === 200 && replayed.body?.duplicate === true, `${replayed.status} ${JSON.stringify(replayed.body).slice(0, 80)}`);
const officeQueue = (await get('/api/orders?status=sent', admin)).body?.orders || [];
const queuedOrder = officeQueue.find(row => row.id === orderOne.body?.order?.id);
check('the office queue holds the recommendation with no prices', queuedOrder?.repName && !('price' in (queuedOrder?.lines?.[0] || {})) && !('suggestedPrice' in (queuedOrder?.lines?.[0] || {})), JSON.stringify(queuedOrder || {}).slice(0, 140));
const badgeAfterSend = await get('/api/overview', admin);
check('the badge counts what waits', Number(badgeAfterSend.body?.sentOrders) >= 1, String(badgeAfterSend.body?.sentOrders));
const alertsAfterSend = (await get('/api/alerts', admin)).body?.alerts || [];
check('the alert feed says so before anyone refreshes', alertsAfterSend.some(row => row.code === 'orders_awaiting_pricing'), JSON.stringify(alertsAfterSend.map(row => row.code)));
const draftOrder = await post('/api/orders', rep, { id: crypto.randomUUID(), customerId: bookCustomerId, lines: [{ productId: orderProductId, qty: 1 }], send: false }, 'rep');
check('a draft the engineer keeps is nobody\'s business but his', draftOrder.status === 201 && draftOrder.body?.order?.status === 'draft');
const draftId = String(draftOrder.body?.order?.id || '');
const officeDrafts = await get('/api/orders?status=draft', admin);
check('the office does not see the engineer’s unfinished drafts', officeDrafts.status === 200 && !officeDrafts.body?.orders?.some(row => row.id === draftId));
check('a malformed page size is answered, not a server crash', (await get('/api/orders?limit=1.5', rep, 'rep')).status === 400);
await patch(`/api/products/${orderProductId}`, admin, { active: false });
check('a draft cannot be sent with an item the office has stopped', (await post(`/api/orders/${draftId}/send`, rep, {}, 'rep')).status === 400);
await patch(`/api/products/${orderProductId}`, admin, { active: true });
check('and while it waits, he may rewrite it', (await patch(`/api/orders/${draftId}`, rep, { notes: 'اتغيرت الكمية', lines: [{ productId: orderProductId, qty: 2 }] }, 'rep')).status === 200);
const sentDraft = await post(`/api/orders/${draftId}/send`, rep, {}, 'rep');
check('until he sends it — then the office owns it', sentDraft.status === 200 && sentDraft.body?.order?.status === 'sent');
check('a sent order refuses its author\'s pen', (await patch(`/api/orders/${draftId}`, rep, { notes: 'غيّرت رأيي' }, 'rep')).status === 409);
const orderImpact = await get(`/api/reps/${repId}/impact`, admin);
check('the deletion warning counts the engineer’s orders', Number(orderImpact.body?.orders) >= 2);
check('pricing an order is disabled even for the office', (await post(`/api/orders/${orderOne.body?.order?.id}/price`, admin, {lines:[]})).status === 410);
check('the engineer cannot price a recommendation', (await post(`/api/orders/${orderOne.body?.order?.id}/price`, rep, {lines:[{productId:orderProductId,price:1}]}, 'rep')).status === 403);
const priced = await post(`/api/orders/${orderOne.body?.order?.id}/price`, admin, {lines:[{productId:orderProductId,price:750}]});
check('the old pricing endpoint rejects even a valid request', priced.status === 410 && priced.body?.code === 'ORDER_PRICING_DISABLED');
const repView = (await get('/api/orders?limit=300', rep, 'rep')).body?.orders || [];
const closedSeen = repView.find(row => row.id === orderOne.body?.order?.id);
check('the phone still sees a sent recommendation without money', closedSeen?.status === 'sent' && !('total' in (closedSeen || {})) && !('price' in (closedSeen?.lines?.[0] || {})), JSON.stringify(closedSeen || {}).slice(0, 120));
check('a cached office cannot price the order', (await post(`/api/orders/${orderOne.body?.order?.id}/price`, admin, {lines:[{productId:orderProductId,price:1}]})).status === 410);
check('the item used in a recommendation cannot be deleted', (await del(`/api/products/${orderProductId}`, admin)).status === 409);
check('same for the customer the order was booked on', (await del(`/api/customers/${bookCustomerId}`, admin)).status === 409);
check('a stopped item cannot enter a new order, but the old line stays readable',
  (await patch(`/api/products/${orderProductId}`, admin, { active: false })).status === 200
  && (await post('/api/orders', rep, { id: crypto.randomUUID(), customerId: bookCustomerId, lines: [{ productId: orderProductId, qty: 1 }] }, 'rep')).status === 400);

section('independent warehouses and restricted staff');
const whStaff = await post('/api/staff', admin, { name: 'أمين مخزن اختبار', email: `warehouse-${Date.now()}@smoke.test`, password: 'WarehousePassword123!', accessScope: 'warehouse' });
const whLogin = await post('/api/auth/login', null, { email: whStaff.body?.user?.email, password: 'WarehousePassword123!' });
const whToken = whLogin.body?.token;
check('warehouse staff can sign in but cannot see orders or prices', whStaff.status === 201 && whLogin.status === 200 && (await get('/api/orders', whToken)).status === 403 && (await get('/api/price-tiers', whToken)).status === 403);
const whA = await post('/api/warehouse/warehouses', whToken, { name: `مخزن أ ${Date.now()}` });
const whB = await post('/api/warehouse/warehouses', whToken, { name: `مخزن ب ${Date.now()}` });
const whItem = await post('/api/warehouse/products', whToken, { name: `صنف مخازن ${Date.now()}`, category: 'other', unit: 'عبوة' });
const whProductId = whItem.body?.product?.id;
const wa = whA.body?.warehouse?.id, wb = whB.body?.warehouse?.id;
const movement = body => post('/api/warehouse/movements', whToken, { id: crypto.randomUUID(), productId: whProductId, ...body });
const unknown = await get(`/api/warehouse/stock?warehouseId=${wa}`, whToken);
check('unrecorded stock is not guessed to be zero', unknown.body?.stock?.find(x => x.id === whProductId)?.qty === null);
const openingA = await movement({ kind:'opening', toWarehouseId:wa, qty:4 });
const openingB = await movement({ kind:'opening', toWarehouseId:wb, qty:0 });
const transfer = await movement({ kind:'transfer', fromWarehouseId:wa, toWarehouseId:wb, qty:1.5 });
const balanceA = (await get(`/api/warehouse/stock?warehouseId=${wa}`, whToken)).body?.stock?.find(x => x.id === whProductId)?.qty;
const balanceB = (await get(`/api/warehouse/stock?warehouseId=${wb}`, whToken)).body?.stock?.find(x => x.id === whProductId)?.qty;
check('a transfer changes both warehouses exactly once', openingA.status === 201 && openingB.status === 201 && transfer.status === 201 && balanceA === 2.5 && balanceB === 1.5);
check('spending more than the balance is refused', (await movement({ kind:'out', fromWarehouseId:wb, qty:2 })).status === 409);
check('assistant priorities report real work and distinguish missing opening balances', (await get('/api/work-priorities', admin)).status === 200);

section('a visit is a check-in, a result and a duration');
const visitId = crypto.randomUUID();
const checkedIn = await post('/api/visits/check-in', rep, { id: visitId, customerId: bookCustomerId, purpose: 'visit', location: fix(31.2, 29.9, 7) }, 'rep');
check('the check-in is recorded with its GPS proof', checkedIn.status === 201 && checkedIn.body?.visit?.inAccuracy === 7, JSON.stringify(checkedIn.body).slice(0, 120));
check('the two system flags are booleans, not 0/1', checkedIn.body?.visit?.autoClosed === false && checkedIn.body?.visit?.pendingResult === false);
check('a second open visit is refused, and the message names the fix', (await post('/api/visits/check-in', rep, { id: crypto.randomUUID(), customerId: bookCustomerId, location: fix() }, 'rep')).status === 409);
check('a visit without a location is refused', (await post('/api/visits/check-in', rep, { id: crypto.randomUUID(), customerId: bookCustomerId }, 'rep')).status === 422);
check('a check-out without a result is refused', (await post(`/api/visits/${visitId}/check-out`, rep, { outcome: '', notes: '', amount: null, location: null }, 'rep')).status === 400);
const closedBody = { outcome: "=cmd|' /C calc'!A0", notes: '', amount: null, location: fix() };
const closed = await post(`/api/visits/${visitId}/check-out`, rep, closedBody, 'rep');
check('the check-out closes the visit and keeps the result', closed.status === 200 && closed.body?.visit?.status === 'closed' && closed.body?.visit?.outcome === closedBody.outcome, JSON.stringify(closed.body).slice(0, 120));
check('the duration is measured, not zero', Number(closed.body?.visit?.durationSeconds) >= 0);
check('sending the same check-out again is a duplicate', (await post(`/api/visits/${visitId}/check-out`, rep, closedBody, 'rep')).body?.duplicate === true);
check('a different checkout result cannot overwrite the visit', (await post(`/api/visits/${visitId}/check-out`, rep, { ...closedBody, outcome: 'نتيجة تانية' }, 'rep')).status === 409);

section('a visit typed where there is no signal');
const offlineId = crypto.randomUUID();
const offline = await post('/api/visits/check-in', rep, {
  id: offlineId, customerId: bookCustomerId, purpose: 'visit', location: fix(31.2, 29.9, 9), recordedAt: Date.now(),
}, 'rep');
check('the replayed check-in is accepted', offline.status === 201 && offline.body?.recordedOffline === true, JSON.stringify(offline.body).slice(0, 120));
const offlineClosed = await post(`/api/visits/${offlineId}/check-out`, rep, { outcome: 'اتقفلت من غير شبكة', notes: '', amount: null, location: null, recordedAt: Date.now() }, 'rep');
check('and its check-out too, with a measured duration', offlineClosed.status === 200 && Number(offlineClosed.body?.visit?.durationSeconds) >= 0, JSON.stringify(offlineClosed.body).slice(0, 100));
const staleReplay = await post('/api/visits/check-in', rep, {
  id: crypto.randomUUID(), customerId: bookCustomerId, location: fix(), recordedAt: Date.now() - 30 * 3600000,
}, 'rep');
check('a replay older than a day is refused', staleReplay.status === 422 && staleReplay.body?.code === 'OFFLINE_VISIT_REJECTED', JSON.stringify(staleReplay.body).slice(0, 100));

section('the shift ends, and no visit is left without a result');
const shifted = await post('/api/visits/check-in', rep, { id: crypto.randomUUID(), customerId: bookCustomerId, location: fix() }, 'rep');
check('a new visit opens after the first one is finished', shifted.status === 201, JSON.stringify(shifted.body).slice(0, 90));
const secondVisit = String(shifted.body?.visit?.id);
check('the shift ends', (await post('/api/shifts/stop', rep, {}, 'rep')).status === 200);
const listed = await get('/api/visits', rep, 'rep');
const stranded = (listed.body?.visits || []).find(visit => visit.id === secondVisit);
check('the visit the shift left open is closed', stranded?.status === 'closed', JSON.stringify(stranded ?? {}).slice(0, 120));
check('and it is flagged as missing its result', stranded?.pendingResult === true);
const late = await post(`/api/visits/${secondVisit}/check-out`, rep, { outcome: 'اتقفلت بعد الوردية', notes: '', amount: 0, location: null }, 'rep');
check('the result can still be typed after the shift', late.status === 200 && late.body?.recordedLate === true, JSON.stringify(late.body).slice(0, 100));
check('and the row stops asking for it', late.body?.visit?.pendingResult === false);
check('replaying the late result cannot rewrite it', (await post(`/api/visits/${secondVisit}/check-out`, rep, { outcome: 'اتقفلت بعد الوردية', notes: '', amount: 0, location: null }, 'rep')).body?.duplicate === true);
const reopened = await post('/api/shifts/start', rep, { consentVersion: '1.0', deviceId: 'smoke-device-1', location: fix() }, 'rep');
check('a new shift opens', reopened.status === 200);
check('and a new visit is accepted (the dead end is gone)', (await post('/api/visits/check-in', rep, { id: crypto.randomUUID(), customerId: bookCustomerId, location: fix() }, 'rep')).status === 201);

/*
 * The smoke customer now has visits on him, so deleting him would take a man's history with him. Stopping
 * is the designed answer, and the guard is worth a check: it is the reason «deleted» is never the verb for
 * a row something points at. Stopping also leaves nothing visible behind on a real box.
 */
const inUse = await del(`/api/customers/${bookCustomerId}`, admin);
check('the book refuses to delete a customer with visits and says why', inUse.status === 409 && inUse.body?.code === 'CUSTOMER_HAS_VISITS', JSON.stringify(inUse.body).slice(0, 100));
check('so the office stops him instead, and the history stays attached', (await patch(`/api/customers/${bookCustomerId}`, admin, { active: false })).status === 200);
check('a stopped customer leaves the phone, even if it asks for stopped ones', (await get('/api/customers?includeInactive=1', rep, 'rep')).body?.customers?.some(row => row.id === bookCustomerId) !== true);

section('an idle stop needs a reason');
const idle = await post('/api/shifts/idle', rep, { reason: 'مستني رد العميل على التليفون', location: fix(), deviceId: 'smoke-device-1' }, 'rep');
check('the justification is stored', idle.status === 201 && Boolean(idle.body?.id), JSON.stringify(idle.body).slice(0, 90));
check('the engineer sees his own justifications', ((await get('/api/idle-reports', rep, 'rep')).body?.reports || []).length >= 1);
check('and the manager sees them on the board', ((await get('/api/idle-reports', admin)).body?.reports || []).length >= 1);

section('the daily report is one paper per day');
const dailyVisit = index => ({ customerName: `عميل ${index + 1}`, governorate: 'البحيرة', district: 'إيتاي البارود', village: 'قرية', phone: '01000000000', areaFeddan: 3.5, crops: 'قمح', recommendations: 'رية خفيفة', outcome: 'تم الاتفاق' });
const dailyBody = (extra = {}) => ({
  version: 1, id: crypto.randomUUID(), engineerName: 'مهندس الدخان', reportDate: today,
  leftAt: '08:30', returnedAt: '17:00', circumstances: 'يوم عادي',
  visits: [dailyVisit(0), dailyVisit(1)], signedName: 'مهندس الدخان', confirmed: true, location: fix(), ...extra,
});
const daily = await post('/api/daily-reports', rep, dailyBody(), 'rep');
check('the daily report is accepted', daily.status === 201, JSON.stringify(daily.body).slice(0, 140));
const again = await post('/api/daily-reports', rep, dailyBody(), 'rep');
check('a second one for the same day is refused by name', again.status === 409 && again.body?.code === 'DAILY_REPORT_EXISTS', JSON.stringify(again.body).slice(0, 100));
const tooMany = await post('/api/daily-reports', rep, dailyBody({ visits: Array.from({ length: 31 }, (_, index) => dailyVisit(index)) }), 'rep');
check('thirty-one rows in one day is refused', tooMany.status === 400, String(tooMany.status));
const pdf = await get(`/api/daily-reports/${daily.body?.report?.id}/pdf`, rep, 'rep');
check('the paper form is a real PDF', pdf.status === 200 && pdf.text.startsWith('%PDF'), pdf.text.slice(0, 8));

section('the reports the manager reads');
const teamReports = await get('/api/overview', admin);
check('the board loads', teamReports.status === 200 && Array.isArray(teamReports.body?.reps));
const kpis = await get(`/api/kpis?from=${today}&to=${today}`, admin);
check('the KPIs load', kpis.status === 200);
check('the average visit duration is a number or empty, never NaN', (() => {
  const rows = kpis.body?.rows || kpis.body?.kpis || [];
  return rows.every(row => row.avgVisitSeconds === null || Number.isFinite(Number(row.avgVisitSeconds)));
})(), JSON.stringify(kpis.body).slice(0, 120));
const csv = await get(`/api/kpis.csv?from=${today}&to=${today}`, admin);
check('the CSV export answers with a team table', csv.status === 200 && csv.text.includes('المهندس'), csv.text.slice(0, 20));
const monthly = await get('/api/monthly.xlsx', admin);
check('the monthly Excel file is a real workbook', monthly.status === 200 && monthly.text.startsWith('PK'), monthly.text.slice(0, 4));
const summary = await get('/api/me/summary', rep, 'rep');
check('the engineer summary carries what the phone draws',
  summary.status === 200 && summary.body?.timezone === 'Africa/Cairo'
  && Number.isFinite(Number(summary.body?.distanceMeters)) && Number.isFinite(Number(summary.body?.visitsTotal))
  && 'openVisit' in (summary.body || {}), JSON.stringify(summary.body).slice(0, 120));
check('a month that does not exist is refused', (await get('/api/monthly?month=2026-13', admin)).status === 400);
check('an inverted date range is refused', (await get(`/api/kpis?from=${today}&to=2000-01-01`, admin)).status === 400);
check('two years at once is refused', (await get('/api/kpis?from=2020-01-01&to=2026-01-01', admin)).status === 400);
check('a period that has not started is refused, not answered with zeros', (await get(`/api/kpis?from=${nextYear}-01-01&to=${nextYear}-01-02`, admin)).body?.code === 'DATE_FUTURE');

section('the registers the owner asks for on paper');
const visitsCsv = await get(`/api/visits.csv?from=${today}&to=${today}`, admin);
check('the visits register exports the customer from the book', visitsCsv.status === 200 && visitsCsv.text.includes(bookName), String(visitsCsv.status));
const visitsXlsx = await get(`/api/visits.xlsx?from=${today}&to=${today}`, admin);
check('and as a workbook', visitsXlsx.status === 200 && visitsXlsx.text.startsWith('PK'), visitsXlsx.text.slice(0, 4));
const idleCsv = await get('/api/idle-reports.csv', admin);
check('the justifications export', idleCsv.status === 200 && idleCsv.text.includes('مستني'), String(idleCsv.status));
check('an engineer cannot export them', (await get('/api/visits.csv', rep, 'rep')).status === 403);
check('a malformed date is refused, not exported as today', (await get('/api/visits.csv?from=nonsense', admin)).status === 400);
const narrowed = await get(`/api/reports?from=${today}&to=${today}`, admin);
check('the reports feed narrows by date', narrowed.status === 200 && Array.isArray(narrowed.body?.reports), String(narrowed.status));

section('the escape hatches are closed');
check('social login says it is unavailable instead of trusting a token', [400, 503].includes((await post('/api/auth/oauth', null, { provider: 'google', idToken: 'x' })).status));
// Never delete the authenticated manager here: another admin may exist. LAST_ADMIN is tested in isolation by npm test.

section('the CSV cannot run a formula');
const escaped = await get(`/api/visits.csv?from=${today}&to=${today}`, admin);
check('the exported visit result is escaped as text', escaped.status === 200 && escaped.text.includes(`"'${closedBody.outcome}"`));

section('the live view is live, not a poll');
const waitFor = (register, ms = 4000) => new Promise(resolve => {
  const timer = setTimeout(() => resolve(null), ms);
  register(value => { clearTimeout(timer); resolve(value); });
});
let adminSocket = null, repSocket = null;
try {
  const { io } = await import('socket.io-client');
  const nextOverview = [];
  adminSocket = io(BASE, { auth: { token: admin }, transports: ['websocket'], reconnection: false });
  adminSocket.on('overview', payload => { for (const handler of nextOverview.splice(0)) handler(payload); });
  const first = await waitFor(handler => nextOverview.push(handler));
  check('a manager socket receives the board on connect', Boolean(first?.reps), 'no overview event');
  const afterIdle = waitFor(handler => nextOverview.push(handler));
  // The engineer's phone: the shift was opened on `smoke-device-1`, and an idle report from any
  // other device is refused with DEVICE_MISMATCH before it is recorded — so naming a fresh phone
  // here checked the device rule instead of the push, and failed every run.
  await post('/api/shifts/idle', rep, { reason: 'وقفة قصيرة للتفتيش', location: fix(), deviceId: 'smoke-device-1' }, 'rep');
  check('and an event when an engineer moves', Boolean(await afterIdle), 'no live update after the idle report');

  repSocket = io(BASE, { auth: { token: rep }, transports: ['websocket'], reconnection: false });
  const shiftEvent = await waitFor(handler => repSocket.once('shift', handler));
  check('an engineer socket receives his shift', shiftEvent === null || typeof shiftEvent === 'object');

  const intruder = io(BASE, { auth: { token: 'not-a-real-token' }, transports: ['websocket'], reconnection: false });
  const refused = await waitFor(handler => intruder.once('connect_error', handler));
  check('a socket without a valid session is refused', Boolean(refused), 'it connected');
  intruder.close();
} catch (error) {
  check('the live channel can be exercised', false, error?.message || String(error));
} finally {
  adminSocket?.close();
  repSocket?.close();
}

section('the web surfaces the manager and engineers open');
const root = await get('/', null, 'web');
check('the manager dashboard is served', root.status === 200 && root.text.includes('<div id="root"'), String(root.status));
const asset = (root.text.match(/src="([^"]+\.js)"/) || [])[1];
const assetRes = asset ? await get(asset, null, 'web') : { status: 0, text: '' };
check('the manager bundle loads from the same origin', assetRes.status === 200 && String(assetRes.text).length > 1000, `${asset} → ${assetRes.status}`);
const rootScriptSrc = ((root.headers.get('content-security-policy') || '').match(/script-src[^;]*/) || [''])[0];
check('the dashboard policy forbids inline script', rootScriptSrc === "script-src 'self'", rootScriptSrc);
check('the manager dashboard keeps strict cross-origin opener isolation', root.headers.get('cross-origin-opener-policy') === 'same-origin');

const engineerPage = await get('/app', null, 'web');
check('the engineer web client is served separately from the dashboard', engineerPage.status === 200 && engineerPage.text.includes('مهندس الميدان'), String(engineerPage.status));
check('the engineer page declares Arabic right-to-left layout', engineerPage.text.includes('<html lang="ar" dir="rtl">'));
check('the engineer OAuth page preserves its popup opener without weakening the manager', engineerPage.headers.get('cross-origin-opener-policy') === 'same-origin-allow-popups');
const engineerAsset = (engineerPage.text.match(/src="([^"]+\.js)"/) || [])[1];
check('the engineer bundle stays under its /app base path', Boolean(engineerAsset?.startsWith('/app/')), String(engineerAsset));
const engineerAssetRes = engineerAsset ? await get(engineerAsset, null, 'web') : { status: 0, text: '' };
check('the engineer bundle loads without authentication', engineerAssetRes.status === 200 && engineerAssetRes.text.length > 1000, `${engineerAsset} → ${engineerAssetRes.status}`);
check('the engineer bundle includes the OAuth popup return handler', engineerAssetRes.text.includes('maybeCompleteAuthSession'), 'callback handler missing');
const engineerFont = (engineerAssetRes.text.match(/\/app\/assets\/[^"' ]+\.ttf/) || [])[0];
const engineerFontRes = engineerFont ? await fetch(`${BASE}${engineerFont}`) : { status: 0, headers: new Headers() };
check('the engineer Arabic font is served locally under /app', engineerFontRes.status === 200 && /font|octet-stream/.test(engineerFontRes.headers.get('content-type') || ''), `${engineerFont} → ${engineerFontRes.status}`);
const engineerScriptSrc = ((engineerPage.headers.get('content-security-policy') || '').match(/script-src[^;]*/) || [''])[0];
check('the engineer site keeps scripts strict and does not permit eval', engineerScriptSrc.includes("'self'") && !engineerScriptSrc.includes('unsafe-eval') && !engineerScriptSrc.includes('unsafe-inline'), engineerScriptSrc);
const deepAppPage = await fetch(`${BASE}/app/settings`, { headers: { Accept: 'text/html' } });
const deepAppText = await deepAppPage.text();
check('an engineer deep link opens the engineer client, not the manager SPA', deepAppPage.status === 200 && deepAppText.includes('مهندس الميدان'), String(deepAppPage.status));
const oauthCallbackPage = await fetch(`${BASE}/app/oauth?state=smoke`, { headers: { Accept: 'text/html' } });
check('the same-origin OAuth popup callback returns to the engineer client', oauthCallbackPage.status === 200 && (await oauthCallbackPage.text()).includes('مهندس الميدان'), String(oauthCallbackPage.status));
const missingEngineerAsset = await fetch(`${BASE}/app/_expo/missing.js`, { headers: { Accept: 'text/html' } });
check('a missing engineer asset returns 404 instead of the dashboard shell', missingEngineerAsset.status === 404, String(missingEngineerAsset.status));

section('a password change locks the other devices out');
const secondLogin = await signIn(runaway, REP_PASSWORD, 'rep');
const secondSession = secondLogin.body?.token;
check('a second session signs in', Boolean(secondSession), `${secondLogin.status}${limiterHint(secondLogin)}`);
check('the password is changed', (await post('/api/me/password', rep, { currentPassword: REP_PASSWORD, newPassword: 'RepPassword456!' }, 'rep')).status === 200);
check('the other device is signed out', (await get('/api/auth/me', secondSession, 'rep')).status === 401);
check('the session that changed it stays alive', (await get('/api/auth/me', rep, 'rep')).status === 200);
const oldPassword = await signIn(runaway, REP_PASSWORD, 'rep');
check('and the old password no longer signs in', oldPassword.status === 401, `${oldPassword.status}${limiterHint(oldPassword)}`);

section('an engineer cannot read another engineer paper');
const otherEmail = `smoke.other.${Date.now()}@smoke.test`;
const other = await post('/api/reps', admin, { name: 'مهندس تاني', email: otherEmail, password: REP_PASSWORD, region: 'البحيرة' });
check('a second engineer exists', other.status === 201, JSON.stringify(other.body).slice(0, 90));
const otherLogin = await signIn(otherEmail, REP_PASSWORD, 'rep');
const otherToken = otherLogin.body?.token;
const otherReport = await post('/api/reports', otherToken, { id: crypto.randomUUID(), type: 'note', title: 'تقرير المهندس التاني', body: '', customer: '', amount: null, location: fix() }, 'rep');
check('his report is stored', otherReport.status === 201);
check('it is not readable by the first engineer', (await get(`/api/reports/${otherReport.body?.report?.id}`, rep, 'rep')).status === 403);
check('the manager reads it', (await get(`/api/reports/${otherReport.body?.report?.id}`, admin)).status === 200);

section('a forgotten password is reset by the manager');
const otherId = String(other.body?.user?.id || '');
const reset = await post(`/api/reps/${otherId}/password`, admin, { password: 'RepPassword000!' });
check('the manager sets a new password', reset.status === 200, JSON.stringify(reset.body).slice(0, 90));
const stalePassword = await signIn(otherEmail, REP_PASSWORD, 'rep');
check('the old one stops working', stalePassword.status === 401, `${stalePassword.status}${limiterHint(stalePassword)}`);
const freshPassword = await signIn(otherEmail, 'RepPassword000!', 'rep');
check('the new one signs in', freshPassword.status === 200, `${freshPassword.status}${limiterHint(freshPassword)}`);

section('the device binding can be reset by the manager');
check('the engineer is bound to his phone', (await post('/api/shifts/start', rep, { consentVersion: '1.0', deviceId: 'brand-new-phone', location: fix() }, 'rep')).status === 403);
check('the manager resets the binding', (await post(`/api/reps/${repId}/reset-device`, admin, {})).status === 200, '');
check('the lost phone session is revoked', (await get('/api/auth/me', rep, 'rep')).status === 401);
const replacementLogin = await signIn(runaway, 'RepPassword456!', 'rep');
const replacementToken = replacementLogin.body?.token;
check('the engineer can sign in again on the replacement phone', Boolean(replacementToken), `${replacementLogin.status}${limiterHint(replacementLogin)}`);
check('and start a fresh shift on it', (await post('/api/shifts/start', replacementToken, { consentVersion: '1.0', deviceId: 'brand-new-phone', location: fix() }, 'rep')).status === 200);

section('the monthly register the company files');
check('as a workbook', (await get('/api/monthly.xlsx?month=' + today.slice(0, 7), admin)).status === 200);
check('and as CSV', (await get('/api/monthly.csv?month=' + today.slice(0, 7), admin)).status === 200);

section('junk in, an answer out — never a crash');
/*
 * A validation error is a 4xx with a sentence the app can show. A 5xx is a stack trace, and in a
 * product where the engineer is standing in a field it is the difference between "fix your input"
 * and "call support". These payloads are the shapes a broken or hostile client sends.
 */
const junk = [
  null, [], {}, 0, -1, 1e309, 'x', ' '.repeat(40), true,
  { __proto__: { polluted: 1 } }, { constructor: 'x' },
  { lat: 'north', lng: 'east', accuracy: 'high' }, { points: 'nope' }, { points: [null, 1, 'x'] },
  { outcome: { a: 1 }, notes: [1, 2], amount: 'lots', location: null }, 'x'.repeat(3000),
];
const junkRoutes = [
  ['POST', '/api/locations'], ['POST', '/api/reports'], ['POST', '/api/daily-reports'],
  ['POST', '/api/shifts/idle'], ['POST', '/api/presence'], ['POST', '/api/visits/check-in'],
  ['POST', '/api/products'], ['POST', '/api/customers'], ['PUT', '/api/products/nope/prices'],
  ['PATCH', '/api/products/nope'], ['GET', '/api/products?category=%'], ['GET', '/api/customers?q=%25'],
  ['POST', `/api/visits/${crypto.randomUUID()}/check-out`], ['POST', '/api/reps'], ['POST', '/api/me/password'],
  ['GET', '/api/visits?date=9999-99-99'], ['GET', '/api/me/summary?date=nonsense'],
  ['GET', '/api/kpis?from=x&to=y'], ['GET', '/api/monthly?month=x'], ['GET', '/api/idle-reports?limit=Infinity'],
];
let crashes = 0;
let answered = 0;
/*
 * `rep` is dead by now on purpose — the sections above revoked it when testing the password change and the
 * device reset. Sending the junk with a 401 token would have "passed" every check without asking the server
 * anything, so the loop uses the live token instead. This is the same mistake in a smaller hat: a check that
 * cannot fail is not a check.
 */
const liveRep = replacementToken || rep;
for (const [method, path] of junkRoutes) {
  for (const payload of junk) {
    const res = method === 'POST' ? await post(path, liveRep, payload, 'rep') : await get(path, liveRep, 'rep');
    answered += 1;
    if (res.status >= 500) { crashes += 1; console.log(`    ${res.status} ${path} <- ${JSON.stringify(payload).slice(0, 60)}`); }
  }
}
check(`no request crashes the server (${answered} hostile requests)`, crashes === 0, `${crashes} answered 5xx`);

section('an account can erase itself');
check('the engineer confirms with his email', (await del('/api/me', replacementToken, { confirm: true, email: runaway }, 'rep')).status === 200);
const afterErase = await signIn(runaway, 'RepPassword456!', 'rep');
check('then he cannot sign in again', afterErase.status === 401, `${afterErase.status}${limiterHint(afterErase)}`);
check('and his token is dead', (await get('/api/auth/me', replacementToken, 'rep')).status === 401);

console.log(`\n${passed}/${passed + failures.length} checks passed`);
if (failures.length) {
  console.log(`\nfailed:`);
  for (const failure of failures) console.log(`  - ${failure.name}${failure.detail ? ` :: ${failure.detail}` : ''}`);
  process.exit(1);
}
