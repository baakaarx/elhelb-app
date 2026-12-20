import { createInsightsRouter } from './insights.js';
import { hasDecimalPrecision } from './decimal.js';
import { foldSearch, searchColumn } from './search.js';
import { createSalesRouter } from './sales.js';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { createServer } from 'node:http';
import { IncidentLogger } from './incidents.js';
import { createIncidentWatch } from './incidentWatch.js';
import { createHash, randomUUID } from 'node:crypto';
import { Server } from 'socket.io';
import { z } from 'zod';
import { AUTO_CLOSED_OUTCOME, DELETED_REP_ID, runCleanup, runReclaim, Store } from './db.js';
import { MIN_ADMIN_PASSWORD_LENGTH, MIN_REP_PASSWORD_LENGTH, readConfig, type Config } from './config.js';
import { clientHint, clientRoleMismatch, createSession, hashPassword, publicUser, requestToken, requireAuth, sessionUser, verifyPassword, tokenHash, setSessionCookie, clearSessionCookies, setSessionExpiryHeaders, SESSION_MS } from './auth.js';
import { dayBounds, distanceMeters, haversine, identicalRun, implausibleMove, localDate, type GeoPoint } from './geo.js';
import { classifySilence, LOW_BATTERY_PERCENT, PRESENT_FRESH_MS, stationaryMinutes } from './fieldStatus.js';
import { elapsedMinutesText } from './elapsedTime.js';
import { deleteAccountPage, privacyPage } from './privacy.js';
import { OauthError, verifyIdToken } from './oauth.js';
import { consumeTotpCode } from './totp.js';
import { createAgentRouter } from './agent/router.js';
import { createFieldCollectionsRouter } from './fieldCollections.js';
import { createStockRouter } from './stock.js';
import { createPurchasesRouter } from './purchases.js';
import { createStockLotsRouter } from './stockLots.js';
import { mountAccountRoutes } from './accountRoutes.js';
import { mountWorkPriorities } from './workPriorities.js';
import { createNotifier, mountPushRoutes, mountWebPushRoutes } from './pushRoutes.js';
import { configureWebPush } from './webPush.js';
import { mountDailyReports } from './dailyReportsRoutes.js';
import { mountPriceTiers } from './priceTiersRoutes.js';
import { mountTotpRoutes } from './totpRoutes.js';
import { createWarehouseRouter, createStaffRouter } from './warehouse.js';
import { buildXlsx, XLSX_CONTENT_TYPE, type CellValue } from './xlsx.js';
import { contentSecurityPolicy } from './csp.js';

import { installArabicValidation } from './zodArabic.js';
import { backfillInventoryLoss } from './inventoryLoss.js';

const CONSENT_VERSION = '1.0';
/** How far a phone's clock may run ahead before every fix in the batch is refused. */
const CLOCK_SKEW_TOLERANCE_MS = 10 * 60000;
/** GPS points looser than this are cell/network guesses, not reliable field positions. */
const MAX_GPS_ACCURACY_M = 120;
/** Drift below this is normal jitter around "now" and is not treated as a wrong clock. */
const CLOCK_SKEW_FLOOR_MS = 60000;
/**
 * While a visit is open the phone is indoors, where GPS routinely reports 150-400 m accuracy —
 * readings the app deliberately keeps off the trail. Held to the plain `STALE_GPS_MINUTES` that
 * looked like a dead phone, so a normal long meeting in a shop produced a false "انقطاع في إرسال
 * الموقع" for a manager who cannot tell the difference. Inside an open visit the silence is
 * expected for this many minutes before anyone is told to check on the engineer.
 */
const VISIT_STALE_LIMIT_MINUTES = 30;
const credentials = z.object({ email: z.email().max(254).transform(x => x.toLowerCase().trim()), password: z.string().min(1).max(200) });
const oauthLogin = z.object({
  provider: z.enum(['google', 'apple']),
  idToken: z.string().min(40).max(8192),
  /** Apple sends the person's name only on the first authorization, so the app forwards it. */
  name: z.string().trim().max(120).optional(),
});
const newRep = z.object({
  name: z.string().trim().min(2).max(80), email: z.email().max(254).transform(x => x.toLowerCase().trim()),
  password: z.string().min(MIN_REP_PASSWORD_LENGTH).max(200), phone: z.string().trim().max(30).default(''), region: z.string().trim().min(1).max(80),
});
/**
 * Each engineer needs their own colour: the live map draws one pin per account, and every
 * account used to inherit the same default, so a team of six looked like a single person.
 */
const REP_COLORS = ['#28745b', '#1f6feb', '#b8611a', '#7a3ea8', '#0f766e', '#b02a37', '#3f6212', '#a16207'];
function nextRepColor(used: string[]): string {
  const taken = used.map(color => color.toLowerCase());
  const counts = REP_COLORS.map(color => taken.filter(value => value === color).length);
  // The least-used colour keeps a larger team distinguishable instead of repeating the first.
  const fewest = Math.min(...counts);
  return REP_COLORS[counts.indexOf(fewest)];
}
const pointSchema = z.object({
  id: z.uuid(), shiftId: z.uuid(), lat: z.number().finite().min(-90).max(90), lng: z.number().finite().min(-180).max(180),
  accuracy: z.number().finite().positive().max(MAX_GPS_ACCURACY_M).nullable(), speed: z.number().finite().min(0).max(150).nullable(),
  heading: z.number().finite().min(0).lt(360).nullable(), battery: z.number().finite().min(0).max(100).nullable(),
  recordedAt: z.number().int().nonnegative(),
}).strict();
const batchSchema = z.object({ points: z.array(pointSchema).min(1).max(100) }).strict();
const mockLocationSchema = z.object({
  shiftId: z.uuid(), deviceId: z.string().trim().min(3).max(120),
}).strict();
export const REPORT_TYPES = ['visit', 'order', 'collection', 'note', 'issue', 'other'] as const;
const reportLocation = z.object({
  lat: z.number().finite().min(-90).max(90), lng: z.number().finite().min(-180).max(180),
  accuracy: z.number().finite().min(0).max(100000).nullable(),
}).strict();
/** A required, usable GPS fix for operations whose location is mandatory. */
const gpsLocation = reportLocation.extend({
  accuracy: z.number().finite().positive().max(MAX_GPS_ACCURACY_M).nullable(),
});
const newReport = z.object({
  id: z.uuid(), type: z.enum(REPORT_TYPES),
  title: z.string().trim().min(2).max(120), body: z.string().trim().max(4000).default(''),
  customer: z.string().trim().max(120).default(''),
  amount: z.number().finite().min(0).max(1_000_000_000).nullable().default(null),
  location: reportLocation.nullable().default(null),
}).strict();

const startShiftSchema = z.object({
  consentVersion: z.literal(CONSENT_VERSION),
  location: gpsLocation,
  deviceId: z.string().trim().min(3).max(120),
  deviceName: z.string().trim().max(120).optional().default(''),
}).strict();
/**
 * The company's customer book. The office (manager and his sales team) enters it and decides who serves
 * whom; an engineer's phone reads its own slice and cannot add to it. That asymmetry is the design:
 * a name typed in the field is how one farm ends up as three customers and three numbers.
 */
const CUSTOMER_STAGES = ['new', 'following', 'active', 'dormant', 'lost'] as const;
type CustomerStage = typeof CUSTOMER_STAGES[number];
const customerFields = z.object({
  name: z.string().trim().min(2, 'اسم العميل / المزرعة مطلوب.').max(120),
  phone: z.string().trim().max(30).default(''),
  // The two halves of «where he is» are what the list is divided by. Free text on purpose: the office
  // types طنطا the same way it types المحلة, and the area workbench matches on it.
  governorate: z.string().trim().max(80).default(''),
  district: z.string().trim().max(80).default(''),
  village: z.string().trim().max(120).default(''),
  notes: z.string().trim().max(1000).default(''),
  stage: z.enum(CUSTOMER_STAGES).default('new'),
  lostReason: z.string().trim().max(300).default(''),
  /*
   * Where the customer actually is. Optional, and staying optional is the point: a business that has
   * been running for years has customers entered before this existed, and a coordinate typed from
   * memory is worse than none — it would make every honest check-in look like a bad one.
   */
  lat: z.number().finite().min(-90).max(90).nullable().optional(),
  lng: z.number().finite().min(-180).max(180).nullable().optional(),
});
// repId is only meaningful on create. Null is a real answer — «the company's customer, not handed to
// anybody yet» — and a wrong id is refused rather than quietly read as «nobody».
const newCustomer = customerFields.extend({
  repId: z.uuid('اختار المهندس من القائمة، أو سيبه من غير مهندس يفضل عميل شركة.').nullable().optional(),
  // Which column of the price list he buys at. Null is «nobody decided», which is not the same as a
  // default rate: an order for such a customer is priced by hand, and the invoice keeps what was chosen.
  priceTierId: z.uuid('اختار نوع السعر من القائمة، أو سيبه من غير تحديد يتسعّر باليد.').nullable().optional(),
}).strict();
/**
 * The edit body of the customer book, spelled out field by field instead of `.partial()` — and the
 * difference is how this file used to destroy records.
 *
 * `.partial()` makes every key optional but leaves the create-time defaults attached, so a body of
 * `{ active: false }` parsed into `phone: ''`, `governorate: ''`, `stage: 'new'`, and the route — which
 * writes what the parse produced — stamped those empties over a real customer. Pressing «وقف» on a man in
 * the dashboard erased his phone number and his area. A key the caller did not send has to stay absent,
 * so each default is taken off (`unwrap`) here rather than inherited into the patch.
 */
const patchCustomer = z.object({
  name: customerFields.shape.name.optional(),
  phone: customerFields.shape.phone.unwrap().optional(),
  governorate: customerFields.shape.governorate.unwrap().optional(),
  district: customerFields.shape.district.unwrap().optional(),
  village: customerFields.shape.village.unwrap().optional(),
  notes: customerFields.shape.notes.unwrap().optional(),
  stage: customerFields.shape.stage.unwrap().optional(),
  lostReason: customerFields.shape.lostReason.unwrap().optional(),
  active: z.boolean().optional(),
  // Null is a decision here («من غير تحديد» — price his orders by hand); an absent key is not a decision.
  priceTierId: z.uuid('اختار نوع السعر من القائمة، أو «من غير تحديد» يتسعّر باليد.').nullable().optional(),
}).strict();
/**
 * A visit is booked against a row of the book, not a string. customerName stays accepted and is
 * ignored: a phone that cached an old payload must not be refused for a cosmetic key, and the name on
 * the row comes from the customer, so it cannot drift.
 */
const newVisit = z.object({
  id: z.uuid(),
  customerId: z.uuid('لازم تختار العميل من قائمتك — الزيارة تتسجل على عميل من قائمة الشركة.'),
  customerName: z.string().trim().max(120).optional().default(''),
  governorate: z.string().trim().max(80).default(''),
  district: z.string().trim().max(80).default(''),
  village: z.string().trim().max(120).default(''),
  phone: z.string().trim().max(30).default(''),
  purpose: z.enum(['visit', 'order', 'collection', 'note', 'issue', 'other']).default('visit'),
  notes: z.string().trim().max(1000).default(''),
  location: gpsLocation,
  deviceId: z.string().trim().min(3).max(120).optional(),
  deviceName: z.string().trim().max(120).optional(),
  /**
   * The moment the engineer actually checked in, sent only by the offline queue (a live request
   * has no reason to name a time the server already knows).
   */
  recordedAt: z.number().int().nonnegative().optional(),
}).strict();
const closeVisit = z.object({
  /**
   * The check-out sheet marks this field required, but the server accepted an empty one: a
   * visit could close with no result in the manager's timeline. The rule now lives here too,
   * so an older build (or a direct API call) cannot produce a result-less visit.
   */
  outcome: z.string().trim().min(2, 'اكتب نتيجة الزيارة قبل الإنهاء.').max(1000),
  notes: z.string().trim().max(1000).default(''),
  amount: z.number().finite().min(0).max(1_000_000_000).nullable().default(null),
  location: reportLocation.nullable().default(null),
  /** Same as a check-in: the instant the phone closed the visit, when it had no signal. */
  recordedAt: z.number().int().nonnegative().optional(),
  requestId: z.string().uuid().optional(),
  requestCapturedAt: z.number().int().nonnegative().optional(),
}).refine(data => (data.requestId === undefined) === (data.requestCapturedAt === undefined), 'بيانات تأكيد الإنهاء غير مكتملة.')
  .refine(data => data.requestId === undefined || data.recordedAt === undefined || data.recordedAt === data.requestCapturedAt, 'وقت الإنهاء لا يطابق الطلب الأصلي.');

/** Maximum age of a queued visit, visit result or sent order: seven elapsed days. */
const OFFLINE_WINDOW_MS = 7 * 24 * 3600000;

/**
 * The order the field agrees, priced by the office.
 *
 * Two facts ride on one row of this table, and they have two different authors: which farm promised
 * what quantities (the engineer, from the office's own customer book and the office's own catalogue —
 * no hand-typed customer name anywhere, the same rule a visit obeys), and what that came to in money
 * (the office, after the fact). The schemas keep the authors apart: the phone cannot send a price and
 * the office cannot send a line.
 */
const orderLineInput = z.object({
  productId: z.uuid('اختار الصنف من قائمة الأصناف.'),
  // The same bounds the `qty` column enforces (server/src/db.ts): a schema looser than the database
  // turns a typo into a 500 instead of the sentence that names the field.
  qty: z.number().positive('الكمية لازم تكون رقم أكبر من صفر.').lte(100000, 'الكمية دي أكبر من طلبيتين — اقسمها.'),
  notes: z.string().trim().max(300).default(''),
}).strict();
const newOrder = z.object({
  id: z.uuid(),
  customerId: z.uuid('الطلبية تتسجل على عميل من قائمتك — اختاره من القائمة.'),
  visitId: z.uuid().optional(),
  notes: z.string().trim().max(2000).default(''),
  lines: z.array(orderLineInput).max(100).default([]),
  recommendation: z.string().trim().max(4000).default(''),
  // A press in the field means «send this»: the draft state exists for a phone that saves its work
  // to keep editing, and the office queue never sees an order that stayed one.
  send: z.boolean().default(true),
  /** The moment the order was actually written, sent by the offline queue like a check-in. */
  recordedAt: z.number().int().nonnegative().optional(),
}).strict().refine(data => (data.recommendation.length > 0) !== (data.lines.length > 0), {
  message: 'اكتب ترشيح الطلبية أو اختار أصنافًا، وليس الاثنين معًا.',
}).refine(data => !data.recommendation || data.send, { message: 'ترشيح المهندس يُرسل للمكتب مباشرة.' });
const patchOrder = z.object({
  notes: z.string().trim().max(2000).optional(),
  // A whole replacement, not a diff: the sheet holds the order, and «replace line 3 only» is a client
  // that thinks it knows a line the server has never seen.
  lines: z.array(orderLineInput).min(1, 'الطلبية محتاجة صنف واحد على الأقل.').max(100).optional(),
}).strict();
const sendOrder = z.object({
  /** Same offline window as creating: a replayed send carries the minute the press happened. */
  recordedAt: z.number().int().nonnegative().optional(),
}).strict();

export function createApp(overrides: Partial<Config> = {}) {
  // Validation text is part of the product: see zodArabic.ts for why this is configured once here
  // rather than passed to every schema in the file.
  installArabicValidation();
  const config = { ...readConfig(), ...overrides };
  const store = new Store(config.dbPath, { seedDefaultPriceTiers: !config.production });
  /*
   * A database restored from a release that predates `inventory_loss_values_v1` has a year of
   * write-offs and counts with no cost on them. They are priced here, once, at boot: the table is
   * idempotent, so every later start finds them all recorded and writes nothing. A failure must not
   * stop the server — the shop still has to sell — so it is logged and the report keeps counting the
   * unpriced movements, which is the honest state rather than a refusal to open.
   */
  try {
    const priced = backfillInventoryLoss(store);
    if (priced > 0) console.log(`inventory loss: priced ${priced} movement(s) recorded before the table existed`);
  } catch (error) {
    console.error('inventory loss backfill failed; unpriced movements stay counted in the profit report:', error);
  }
  const app = express();
  const httpServer = createServer(app);
  /*
   * The incident log is created before any middleware, so everything that can refuse a request is
   * already watched by the time the first one arrives. `config.incidentLogPath === null` turns it
   * off entirely: the tests that assert on responses do not need a file, and a deployment may
   * prefer journald.
   */
  const incidents = new IncidentLogger({
    file: config.incidentLogPath ?? '',
    enabled: config.incidentLogPath !== null,
  });
  const watch = createIncidentWatch(incidents);
  const originCheck = (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    callback(null, !origin || config.allowedOrigins.includes(origin));
  };
  const io = new Server(httpServer, { cors: { origin: originCheck }, maxHttpBufferSize: 128 * 1024, serveClient: false });
  app.disable('x-powered-by');
  // Behind Caddy every request arrives from 127.0.0.1. Without this the rate limiters would
  // share one bucket for the whole team (`TRUST_PROXY=loopback` by default, see config.ts).
  app.set('trust proxy', config.trustProxy);
  app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    // The engineer app is served from the same origin; production keeps SAMEORIGIN framing.
    frameguard: config.production ? { action: 'sameorigin' } : false,
    crossOriginResourcePolicy: config.production ? { policy: 'same-origin' } : false,
  }));
  /*
   * The policy is set here, before any route, not in index.ts: the server-rendered pages
   * (`/privacy`, `/delete-account`) end the response inside their own handler, so a middleware
   * registered after the routes — which is where it used to live — never ran for them and the
   * two pages the stores link to were served with no policy at all.
   */
  app.use((req, res, next) => {
    if (config.production && !req.path.startsWith('/api') && !req.path.startsWith('/socket.io')) {
      // The request's own host is what Socket.IO upgrades to, so the policy names it instead of
      // allowing a websocket to any host at all.
      res.setHeader('Content-Security-Policy', contentSecurityPolicy(req.headers.host));
    }
    next();
  });
  app.use(cors({ origin: originCheck, exposedHeaders: ['X-Mandoub-Session-Expires-At', 'X-Mandoub-Session-Remaining-Ms'] }));
  // Before every router: this is the only place that sees the status of a request that a router
  // refused on its own, and the only one that sees a 404 from the catch-all at the end.
  app.use(watch.middleware);
  // A receipt photo is a base64 data URL and cannot fit the ordinary 128 KB budget, so this one
  // route gets its own parser before the global one. It is still finite, and the router refuses a
  // string longer than its own cap with an Arabic sentence the engineer can act on.
  /*
   * A cheap gate before any body is read.
   *
   * `express.json` used to run on every request, from the first byte, and only then did the API
   * limiter get a look. Reading the body first means a caller can make the process allocate and
   * parse up to the limit — 128 KB, or 768 KB on the collections route — before anything counts
   * the call, and an anonymous flood can spend the whole memory budget without a single request
   * being throttled. An announced `Content-Length` above the route's own cap is refused here,
   * without reading a body at all, so an oversized upload costs one header parse.
   *
   * This is not the authorization limit and does not replace it: it is per-address, it is loose,
   * and it only guards the parse. Requests that carry no body pass through untouched.
   */
  const bodyGate = rateLimit({
    windowMs: 60000,
    limit: config.bodyGateLimit,
    standardHeaders: false,
    legacyHeaders: false,
    skip: (req) => !req.headers['content-length'] && !req.headers['transfer-encoding'],
    message: { error: 'طلبات كثيرة جدًا. حاول بعد دقيقة.' },
  });
  app.use((req, res, next) => {
    const declared = Number(req.headers['content-length']);
    // Chunked bodies have no declared length; the route's own limit still bounds them.
    const cap = req.path.startsWith('/api/field-collections') ? 768 * 1024 : 128 * 1024;
    if (Number.isFinite(declared) && declared > cap) {
      res.status(413).json({ error: 'حجم البيانات المرسلة أكبر من المسموح.' });
      return;
    }
    bodyGate(req, res, next);
  });
  app.use('/api/field-collections', express.json({ limit: '768kb' }));
  app.use(express.json({ limit: '128kb' }));
  // Anonymous calls are counted per address; signed-in ones per session token. Keying only by
  // address made twenty engineers behind one office NAT share a single budget, so the whole
  // team started seeing 429s at random during the day.
  const identityKey = (req: express.Request) => {
    const token = requestToken(req);
    // Only a token that belongs to a live session counts: otherwise a client could mint a
    // random header on every call and land in a fresh bucket, which is no limit at all.
    const user = token ? sessionUser(store, token) : undefined;
    if (user) return `user:${user.id}`;
    return `ip:${ipKeyGenerator(req.ip ?? '')}`;
  };
  const apiLimiter = rateLimit({ ...config.apiRateLimit, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: identityKey, message: { error: 'طلبات كثيرة جدًا. حاول بعد دقيقة.' } });
  // High-frequency GPS has its own authenticated per-representative budget, so one busy
  // office IP does not throttle the whole team's one-second updates.
  app.use('/api', (req, res, next) => req.path === '/locations' ? next() : apiLimiter(req, res, next));
  if (!store.get("SELECT id FROM users WHERE role='admin'")) {
    if (!config.adminPassword) throw new Error('ADMIN_PASSWORD is required to initialize the first administrator.');
    store.run('INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES (?,?,?,?,?,?)', randomUUID(), 'متابعة الهلب', config.adminEmail, hashPassword(config.adminPassword), 'admin', Date.now());
  }
  const auth = requireAuth(store);
  mountTotpRoutes(app, { store, auth });
  const adminOnly = requireAuth(store, 'admin');
  app.use('/api/warehouse', auth, createWarehouseRouter(store));
  app.use('/api/staff', adminOnly, createStaffRouter(store, id => io.in(`user:${id}`).disconnectSockets(true)));
  app.use('/api/sales', adminOnly, createSalesRouter(store,config.timezone,orderId=>{
    io.to('admins').emit('order',{id:orderId,sold:true});invalidateKpis();broadcast();
    const order=store.get('SELECT user_id AS userId FROM orders WHERE id=?',orderId);
    if(order?.userId) notifyUser(String(order.userId),'تم تسجيل فاتورة طلبك','المكتب سجل فاتورة لطلبية من طلبياتك. افتح التطبيق لمراجعة حالتها.',{type:'order_invoiced',orderId});
  }, watch.recordError));
  // Field collections: the engineer files, the office decides. Mounted with plain `auth` because
  // the engineer files his own; each route checks the role it needs.
  app.use('/api/field-collections', auth, createFieldCollectionsRouter(store));
  app.use('/api/stock', auth, createStockRouter(store));
  // The buying side: what the goods cost. Mounted under the same path as the rest of the warehouse
  // so a storekeeper's screens and an owner's reports read one API, but the routes inside are
  // admin-only — a warehouseman receives goods, he does not agree their price.
  app.use('/api/stock', auth, createPurchasesRouter(store));
  app.use('/api/stock', auth, createStockLotsRouter(store, config.timezone));
  app.use('/api/sales-insights', adminOnly, createInsightsRouter(store,config.timezone));
  // «أولويات الشغل» — the morning screen — answers only questions about the books, so it lives in
  // its own module with no dependency beyond the store.
  mountWorkPriorities(app, { store, adminOnly });

  const repOnly = requireAuth(store, 'rep');
  const locationLimiter = rateLimit({ windowMs: 60000, limit: 240, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: (_req, res) => String(res.locals.user.id), message: { error: 'تحديثات موقع كثيرة جدًا. حاول بعد دقيقة.' } });
  const mockLocationLimiter = rateLimit({ windowMs: 60 * 60000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: (_req, res) => String(res.locals.user.id), message: { error: 'تم تسجيل بلاغات كثيرة عن الموقع الوهمي. حاول بعد ساعة.' } });
  const pushRegistrationLimiter = rateLimit({ windowMs: 60 * 60000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: (_req, res) => String(res.locals.user.id), message: { error: 'طلبات تسجيل الإشعارات كثيرة. حاول بعد ساعة.' } });
  // Notifications: token ownership, the device rule, and the one sender the rest of the API uses.
  const notifyUser = createNotifier(store);
  mountPushRoutes(app, { store, repOnly, registrationLimiter: pushRegistrationLimiter });
  // Browser push for the office: off unless the installation generated a VAPID pair, in which
  // case the dashboard shows its subscribe button and the same notifyUser reaches it.
  configureWebPush(String(config.vapidPublicKey || ''), String(config.vapidPrivateKey || ''), `mailto:${config.privacyContact}`);
  mountWebPushRoutes(app, { store, adminOnly, registrationLimiter: pushRegistrationLimiter, publicKey: String(config.vapidPublicKey || '') });
  /**
   * The manager's browser alert for a NEW order only. The socket `order` event also carries
   * edits, customer changes and sales — pushing on every one of those would teach him to ignore
   * the notification. A fresh order is the one that carries a noticeId, and it must still be
   * `sent`; both guards live here so no future call site can skip them by accident.
   */
  const notifyAdminsOfNewOrder = (payload: { id?: unknown; noticeId?: unknown; customerName?: unknown; repName?: unknown }) => {
    if (typeof payload.noticeId !== 'number') return;
    const orderId = String(payload.id ?? '');
    if (!orderId) return;
    const order = store.get('SELECT status FROM orders WHERE id=?', orderId) as { status: string } | undefined;
    if (order?.status !== 'sent') return;
    const admins = store.all("SELECT id FROM users WHERE role='admin'") as Array<{ id: string }>;
    if (!admins.length) return;
    const customer = typeof payload.customerName === 'string' ? payload.customerName : '';
    const rep = typeof payload.repName === 'string' ? payload.repName : '';
    const body = customer ? `${customer}${rep ? ` · المهندس ${rep}` : ''}` : 'وصلت طلبية جديدة إلى مكتب الميدان.';
    for (const admin of admins) notifyUser(admin.id, 'طلبية جديدة من الميدان', body, { type: 'new_order', orderId });
  };
  app.post('/api/security/mock-location', repOnly, mockLocationLimiter, (req, res) => {
    const parsed = mockLocationSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'بيانات رصد الموقع غير صالحة.' }); return; }
    const user = res.locals.user;
    const shift = store.get('SELECT id, device_id FROM shifts WHERE id=? AND user_id=? AND ended_at IS NULL', parsed.data.shiftId, user.id) as { id: string; device_id: string } | undefined;
    if (!shift) { res.status(409).json({ error: 'الوردية غير مفتوحة لهذا الحساب.', code: 'SHIFT_NOT_OPEN' }); return; }
    const boundDevice = String(shift.device_id || user.device_id || '').trim();
    if (!boundDevice) { res.status(409).json({ error: 'الوردية غير مرتبطة بجهاز موثّق.', code: 'DEVICE_NOT_BOUND' }); return; }
    if (parsed.data.deviceId !== boundDevice) {
      res.status(403).json({ error: 'بلاغ الموقع صادر من هاتف غير مرتبط بالوردية.', code: 'DEVICE_MISMATCH' }); return;
    }
    const result = store.run('INSERT OR IGNORE INTO mock_location_events(id,user_id,shift_id,device_id,created_at) VALUES (?,?,?,?,?)',
      randomUUID(), user.id, shift.id, parsed.data.deviceId, Date.now());
    if (result.changes) {
      store.audit(user.id, 'location.mock_detected', { shiftId: shift.id });
      invalidateKpis(); broadcast();
    }
    res.status(result.changes ? 201 : 200).json({ ok: true, duplicate: !result.changes });
  });
  const dayStatsCache = new Map<string, { day: string; computedAt: number; distanceMeters: number; pointCount: number; stationaryMinutes: number }>();
  // A month for the whole team is hundreds of thousands of fixes. The page, the CSV and the
  // workbook ask for the same rows seconds apart, so the result is reused — and any change the
  // manager could be looking for (a visit, a report, an account) clears it immediately.
  const KPI_CACHE_MS = 30000;
  // Process-local: startup must complete its cleanup, and a later failure remains visible until a successful retry.
  let cleanupFailed = false;
  const kpiCache = new Map<string, { at: number; rows: ReturnType<typeof kpiRows> }>();
  function invalidateKpis() { kpiCache.clear(); }
  // A leaked password list is replayed from many addresses, so the per-IP limiter alone is not
  // enough: too many failures on one account also freeze that account for a minute.
  const LOGIN_FAILURE_LIMIT = config.loginAccountLimit;
  const LOGIN_FAILURE_WINDOW = config.loginRateLimit.windowMs;
  const loginFailures = new Map<string, { count: number; resetAt: number }>();
  /*
   * The manager account is never locked out by password guessing.
   *
   * The per-account freeze is right for an engineer: a leaked password list is replayed across many
   * addresses, and slowing one account down costs the attacker guesses. For the one account that can
   * do everything, the same rule hands anyone who knows the address a lever — six wrong passwords
   * from anywhere stop the manager from signing in for the rest of the window, and repeating it keeps
   * him out. The address is public: it is the one printed on invoices and given to the team.
   *
   * What still protects it, without that lever: the per-IP limiter in front of this route, scrypt on
   * every attempt (unknown accounts included, so there is no cheap path), and the second factor the
   * manager needs after the password. Wrong passwords are still counted for the audit trail — they
   * just do not freeze this one account.
   */
  const lockedOutAccount = (email: string) => email.trim().toLowerCase() === String(config.adminEmail).trim().toLowerCase();
  function loginIsFrozen(email: string): boolean {
    const record = loginFailures.get(email);
    return !!record && record.resetAt > Date.now() && record.count >= LOGIN_FAILURE_LIMIT;
  }
  function noteLoginFailure(email: string) {
    const now = Date.now();
    const record = loginFailures.get(email);
    const next = record && record.resetAt > now
      ? { count: record.count + 1, resetAt: record.resetAt }
      : { count: 1, resetAt: now + LOGIN_FAILURE_WINDOW };
    loginFailures.set(email, next);
    if (loginFailures.size > 2000) {
      for (const [key, value] of loginFailures) if (value.resetAt <= now) loginFailures.delete(key);
      // Guessing at thousands of different addresses leaves nothing to expire, so the map used
      // to grow without limit and every later failure paid for a full scan. Dropping the oldest
      // entries keeps the cost flat; the limit that matters (per account) still applies.
      if (loginFailures.size > 4000) {
        let excess = loginFailures.size - 3000;
        for (const key of loginFailures.keys()) { if (excess <= 0) break; loginFailures.delete(key); excess -= 1; }
      }
    }
  }

  function endShift(userId: string) {
    const shift = store.get('SELECT id FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', userId);
    if (shift) {
      const now = Date.now();
      store.run('UPDATE shifts SET ended_at=? WHERE id=?', now, shift.id);
      // The visit still running belongs to this shift. Leaving it open made the next check-in
      // fail with "لديك زيارة مفتوحة" — on a phone that only shows it in another tab — and kept
      // a stopwatch alive on both screens for the rest of the day.
      store.run(`UPDATE visits SET status='closed', auto_closed=1, checked_out_at=?,
          duration_seconds = MAX(0, (? - checked_in_at) / 1000),
          outcome = CASE WHEN TRIM(COALESCE(outcome,''))='' THEN ? ELSE outcome END
        WHERE user_id=? AND status='open'`, now, now, AUTO_CLOSED_OUTCOME, userId);
      store.audit(userId, 'shift.stop');
    }
  }
  function repSnapshot(user: Record<string, any>) {
    const location = store.get('SELECT *, received_at AS receivedAt FROM locations WHERE user_id=? ORDER BY recorded_at DESC, received_at DESC LIMIT 1', user.id);
    const openShift = store.get('SELECT * FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', user.id);
    /*
     * A finished shift used to make the card print «—» where the manager needs a time. The bare
     * dash reads as «مفيش بيانات وصلت», which is the opposite of what happened: the engineer
     * closed his day (or forgot to). The newest shift of the last day is reported with its state,
     * so «انتهت الوردية ٢:١٠ م» and «مفيش وردية النهارده» stay two different sentences.
     */
    const shift = openShift || store.get(
      'SELECT * FROM shifts WHERE user_id=? AND ended_at IS NOT NULL AND ended_at>=? ORDER BY ended_at DESC LIMIT 1',
      user.id, Date.now() - 24 * 3600000);
    const bounds = dayBounds(localDate(config.timezone), config.timezone);
    const day = localDate(config.timezone);
    let stats = dayStatsCache.get(user.id);
    if (!stats || stats.day !== day || Date.now() - stats.computedAt > 15000) {
      const points = store.all('SELECT lat,lng,accuracy,speed,recorded_at AS recordedAt FROM locations WHERE user_id=? AND recorded_at>=? AND recorded_at<? ORDER BY recorded_at, received_at', user.id, bounds.start, bounds.end) as unknown as GeoPoint[];
      stats = {
        day, computedAt: Date.now(), pointCount: points.length,
        distanceMeters: Math.round(distanceMeters(points)),
        // Same array, same walk: how long he has been sitting inside one spot. Cheap to add, and
        // it is the positive half of the story the outage alert only told backwards.
        stationaryMinutes: stationaryMinutes(points),
      };
      // One entry per engineer; the map is cleared hourly, and a hard cap keeps a long-lived
      // process from growing it without bound if accounts are created and removed often.
      if (dayStatsCache.size > 500) dayStatsCache.clear();
      dayStatsCache.set(user.id, stats);
    }
    const online = io.sockets.adapter.rooms.get(`user:${user.id}`)?.size ? true : !!user.last_seen && Date.now() - user.last_seen < 75000;
    const visitStats = store.get(`SELECT COUNT(*) AS total, SUM(CASE WHEN status='open' THEN 1 ELSE 0 END) AS open FROM visits WHERE user_id=? AND checked_in_at>=? AND checked_in_at<?`, user.id, bounds.start, bounds.end);
    const openVisit = store.get("SELECT id, customer_name AS customerName, checked_in_at AS checkedInAt FROM visits WHERE user_id=? AND status='open' ORDER BY checked_in_at DESC LIMIT 1", user.id);
    /*
     * Every fix is supposed to carry the phone's battery, but two paths send none: the headless
     * background task (`trackingTask.ts` has no battery reading) and the shift-start point. Without
     * a fallback the card printed «—» and the low-battery warning went quiet for an engineer whose
     * phone was at ٦٪ ten minutes ago — so the newest *reading* is what gets reported, with its age.
     */
    const batteryRow = store.get('SELECT battery, recorded_at AS recordedAt FROM locations WHERE user_id=? AND battery IS NOT NULL AND recorded_at>=? ORDER BY recorded_at DESC, received_at DESC LIMIT 1',
      user.id, Date.now() - 24 * 3600000);
    const battery = batteryRow ? { percent: Number(batteryRow.battery), recordedAt: Number(batteryRow.recordedAt) } : null;
    return {
      ...publicUser(user), lastSeen: user.last_seen || null, online, tracking: !!openShift,
      // The team page shows when the engineer joined; without it the page printed "today".
      createdAt: user.created_at || null,
      shiftStartedAt: shift?.started_at || null,
      // `open` = the stopwatch is running; `ended` = the day was closed (recently), and the two
      // timestamps below are the proof; `none` = no shift at all in the last day.
      shiftState: openShift ? 'open' as const : shift ? 'ended' as const : 'none' as const,
      shiftEndedAt: !openShift && shift?.ended_at != null ? Number(shift.ended_at) : null,
      location: location ? { lat: location.lat, lng: location.lng, accuracy: location.accuracy, speed: location.speed, heading: location.heading, battery: location.battery, recordedAt: location.recorded_at, receivedAt: location.receivedAt, source: location.source } : null,
      // The newest battery reading, whatever fix it rode in on — see the note above.
      battery,
      distanceMeters: stats.distanceMeters, pointCount: stats.pointCount,
      visitsToday: Number(visitStats?.total || 0), openVisit: openVisit || null,
      stationaryMinutes: stats.stationaryMinutes,
      // The window the map should call "لا إشارة" for this engineer: a visit in progress widens it,
      // exactly as /api/alerts does. Shipped per rep so the two screens cannot drift apart.
      staleLimitMinutes: openVisit ? Math.max(config.staleGpsMinutes, VISIT_STALE_LIMIT_MINUTES) : config.staleGpsMinutes,
      // Classified here, not in the browser: only the server has both the silence length and the
      // last time this phone reached the API, and the map must not invent its own verdict.
      gap: {
        kind: classifySilence({
          silenceMs: location ? Date.now() - Number(location.recorded_at) : Number.POSITIVE_INFINITY,
          limitMs: (openVisit ? Math.max(config.staleGpsMinutes, VISIT_STALE_LIMIT_MINUTES) : config.staleGpsMinutes) * 60000,
          presenceMs: user.last_seen ? Date.now() - Number(user.last_seen) : Number.POSITIVE_INFINITY,
        }),
        silenceMinutes: location ? Math.max(0, Math.round((Date.now() - Number(location.recorded_at)) / 60000)) : null,
        battery: battery?.percent ?? null,
      },
      /*
       * What this phone is still holding. `null` means «this build does not report it» — an old
       * app, or a phone that has not called presence since the update — and is deliberately not
       * `0`, which would read as «everything is delivered» on a phone that never said so.
       */
      outbox: outboxStatus(user.id),
    };
  }
  /*
   * A phone can hold field work the office cannot see.
   *
   * An order or a check-in the server refused — or one still waiting to be retried — sits in the
   * device outbox with a counter the office had no way to read. From the office everything looked
   * delivered: the customer's balance matched, the visit was closed, nothing was pending. The
   * engineer's phone disagreed, and nobody could tell until the month was reconciled.
   *
   * The phone reports the counts on a call it already makes every fifteen seconds while the app is
   * open (`/api/me/shift`), and the office sees them on the team card. Only counts cross the wire —
   * no payload, no customer name — and a phone that predates this field reports nothing, which the
   * office reads as «unknown», never as «all clear».
   */
  const outboxReport = z.object({
    pending: z.number().int().min(0).max(100000),
    rejected: z.number().int().min(0).max(100000),
  }).strict();
  /**
   * Reads the outbox counts from `?pending=` and `?rejected=`.
   *
   * Query parameters, not a body, because the call that carries them is a GET the app polls; a GET
   * with a body is not something every proxy forwards. Returns false only when a count was sent and
   * is not a small non-negative integer — a phone that sends neither is simply an old build.
   */
  function recordOutbox(userId: string, query: Record<string, unknown>): boolean {
    const raw = query?.pending === undefined && query?.rejected === undefined
      ? undefined : { pending: query.pending, rejected: query.rejected };
    if (raw === undefined) return true;
    const parsed = outboxReport.safeParse({ pending: Number(raw.pending), rejected: Number(raw.rejected ?? 0) });
    if (!parsed.success) return false;
    store.run('INSERT INTO outbox_status_v1(user_id, pending, rejected, reported_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET pending=excluded.pending, rejected=excluded.rejected, reported_at=excluded.reported_at',
      userId, parsed.data.pending, parsed.data.rejected, Date.now());
    return true;
  }
  function outboxStatus(userId: string) {
    const row = store.get('SELECT pending, rejected, reported_at FROM outbox_status_v1 WHERE user_id=?', userId);
    if (!row) return null;
    return { pending: Number(row.pending), rejected: Number(row.rejected), reportedAt: Number(row.reported_at) };
  }
  function overview() {
    // `id<>?` and not `active=1`: the live map is built from this list, and an engineer who was
    // deactivated must keep his last position on it. The reserved row that owns a deleted account's
    // receipts is excluded explicitly — it is inactive, but so is a real engineer on leave.
    const reps = store.all("SELECT * FROM users WHERE role='rep' AND id<>? ORDER BY created_at, name", DELETED_REP_ID).map(repSnapshot);
    // The orders tab's badge: what the field sent and the office has not opened yet.
    const sentOrders = (store.get("SELECT COUNT(*) AS c FROM orders o WHERE o.status IN ('sent','priced') AND NOT EXISTS(SELECT 1 FROM office_sales_v1 s WHERE s.order_id=o.id) AND NOT EXISTS(SELECT 1 FROM cancelled_orders_v1 c WHERE c.order_id=o.id)")?.c as number) || 0;
    const latestNotice = store.get("SELECT id,metadata FROM audit_log WHERE action='order.notification' ORDER BY id DESC LIMIT 1");
    const latestOrderNoticeId = Number(latestNotice?.id || 0);
    let latestOrderNoticeOrderId:string|null=null;
    try { const value=JSON.parse(String(latestNotice?.metadata || '{}')).orderId; if(typeof value==='string') latestOrderNoticeOrderId=value; } catch { /* old audit records may be malformed */ }
    const latestOrderNoticeSold=!!(latestOrderNoticeOrderId && store.get('SELECT 1 FROM office_sales_v1 WHERE order_id=?',latestOrderNoticeOrderId));
    const newReports = ((store.get("SELECT COUNT(*) AS c FROM reports WHERE status='new'")?.c as number) || 0)
      + ((store.get("SELECT COUNT(*) AS c FROM daily_reports WHERE status='new'")?.c as number) || 0);
    // The dashboard needs the same staleness threshold the alerts use, otherwise the map and
    // the alert list disagree about who lost their signal.
    return { reps, serverTime: Date.now(), timezone: config.timezone, retentionDays: config.retentionDays, cleanupFailed, newReports, sentOrders, latestOrderNoticeId, latestOrderNoticeOrderId, latestOrderNoticeSold, staleGpsMinutes: config.staleGpsMinutes };
  }
  function reportRow(id: string) {
    return store.get(`SELECT r.id, r.user_id AS userId, r.shift_id AS shiftId, r.type, r.title, r.body, r.customer, r.amount,
      r.lat, r.lng, r.accuracy, r.status, r.created_at AS createdAt, r.reviewed_at AS reviewedAt,
      u.name AS repName, u.color AS repColor
      FROM reports r JOIN users u ON u.id=r.user_id WHERE r.id=?`, id);
  }
  const ROUTE_MAX_POINTS = 600;
  /** Evenly spaced sample that always keeps the first and last fix, so the trail still ends on the phone. */
  function thinPolyline<T>(points: T[], max: number): T[] {
    if (points.length <= max) return points;
    const step = (points.length - 1) / (max - 1);
    return Array.from({ length: max }, (_, index) => points[Math.round(index * step)]);
  }
  // A visit the system closed still shows the automatic text until the engineer writes the real
  // result. That comparison is the only thing standing between him and a lost record.
  const PENDING_RESULT_SQL = `(v.auto_closed=1 AND v.outcome='${AUTO_CLOSED_OUTCOME.replace(/'/g, "''")}')`;
  const VISIT_SELECT = `SELECT v.id, v.user_id AS userId, v.customer_name AS customerName, v.customer_id AS customerId, v.governorate, v.district,
    v.village, v.phone, v.purpose, v.notes, v.outcome, v.status, v.checked_in_at AS checkedInAt,
    v.checked_out_at AS checkedOutAt, v.duration_seconds AS durationSeconds,
    v.auto_closed AS autoClosed, v.recorded_offline AS recordedOffline, ${PENDING_RESULT_SQL} AS pendingResult,
    v.in_lat AS inLat, v.in_lng AS inLng, v.in_accuracy AS inAccuracy,
    v.out_lat AS outLat, v.out_lng AS outLng,
    u.name AS repName, u.color AS repColor
    FROM visits v JOIN users u ON u.id = v.user_id`;
  // SQLite has no boolean: the two flags come back as 0/1. They are booleans on the wire so a
  // client can compare with `=== true` instead of guessing (`mobile/src/VisitSheets.tsx` did,
  // and a closed visit was labelled as if it were still running).
  const asVisit = <T extends Record<string, any> | undefined>(row: T): T =>
    (row ? {
      ...row,
      autoClosed: Boolean(row.autoClosed),
      pendingResult: Boolean(row.pendingResult),
      recordedOffline: Boolean(row.recordedOffline),
    } : row) as T;
  function visitRow(id: string) { return asVisit(store.get(`${VISIT_SELECT} WHERE v.id=?`, id)); }
  function visitFilter(filter: { userId?: string; repId?: string; date?: string; status?: string }) {
    const where: string[] = []; const params: any[] = [];
    if (filter.userId) { where.push('v.user_id=?'); params.push(filter.userId); }
    if (filter.repId) { where.push('v.user_id=?'); params.push(filter.repId); }
    if (filter.status) { where.push('v.status=?'); params.push(filter.status); }
    if (filter.date) {
      const bounds = dayBounds(filter.date, config.timezone);
      where.push('v.checked_in_at>=? AND v.checked_in_at<?'); params.push(bounds.start, bounds.end);
    }
    return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
  }
  function listVisits(filter: { userId?: string; repId?: string; date?: string; status?: string }, page?: { limit: number; offset: number }) {
    const { sql, params } = visitFilter(filter);
    return store.all(`${VISIT_SELECT} ${sql} ORDER BY v.checked_in_at DESC,v.id DESC${page ? ' LIMIT ? OFFSET ?' : ''}`,
      ...params, ...(page ? [page.limit, page.offset] : [])).map(asVisit);
  }
  function countVisits(filter: { userId?: string; repId?: string; date?: string; status?: string }) {
    const { sql, params } = visitFilter(filter);
    return Number(store.get(`SELECT COUNT(*) AS n FROM visits v ${sql}`, ...params)?.n ?? 0);
  }
  function dayDistance(userId: string, start: number, end: number) {
    const points = store.all('SELECT lat,lng,accuracy,speed,recorded_at AS recordedAt FROM locations WHERE user_id=? AND recorded_at>=? AND recorded_at<? ORDER BY recorded_at, received_at', userId, start, end) as unknown as GeoPoint[];
    const lastPoint = points[points.length - 1];
    return { meters: Math.round(distanceMeters(points)), points: points.length, first: points[0]?.recordedAt ?? null, last: lastPoint?.recordedAt ?? null, lastAccuracy: lastPoint?.accuracy ?? null };
  }
  /**
   * Distance over a range, walked one day at a time: loading a month of fixes for one engineer
   * at once is millions of rows on a busy installation, while a single shift fits easily.
   */
  // A completed local calendar day is reused by monthly registers. Late offline fixes and
  // retention cleanup explicitly invalidate it; otherwise one replay could leave stale distance
  // in memory for the rest of the process lifetime.
  const DAY_MS = 86400000;
  const dayDistanceCache = new Map<string, { meters: number; points: number }>();
  function invalidateDistanceDay(userId: string, recordedAt: number) {
    const date = localDate(config.timezone, recordedAt);
    const bounds = dayBounds(date, config.timezone);
    dayDistanceCache.delete(`${userId}|${bounds.start}|${bounds.end}`);
  }
  function invalidateDistanceForUser(userId: string) {
    const prefix = `${userId}|`;
    for (const key of dayDistanceCache.keys()) if (key.startsWith(prefix)) dayDistanceCache.delete(key);
  }
  function rangeDistance(userId: string, start: number, end: number) {
    let meters = 0;
    let points = 0;
    const oldestCacheable = Date.now() - config.retentionDays * DAY_MS;
    for (let cursor = start; cursor < end;) {
      // `dayBounds` follows local midnights (including 23/25-hour DST days). Adding 24 hours
      // here shifted all later cut points for a month around a clock change.
      const next = Math.min(end, dayBounds(localDate(config.timezone, cursor), config.timezone).end);
      const key = `${userId}|${cursor}|${next}`;
      const cacheable = next < Date.now() - 5 * 60000 && cursor >= oldestCacheable;
      const hit = cacheable ? dayDistanceCache.get(key) : undefined;
      if (hit) {
        meters += hit.meters;
        points += hit.points;
      } else {
        const day = dayDistance(userId, cursor, next);
        meters += day.meters;
        points += day.points;
        if (cacheable) {
          if (dayDistanceCache.size > 8000) dayDistanceCache.clear();
          dayDistanceCache.set(key, { meters: day.meters, points: day.points });
        }
      }
      cursor = next;
    }
    return { meters: Math.round(meters), points };
  }
  function listReports(filter: { userId?: string; type?: string; status?: string; repId?: string; from?: string; to?: string; limit?: number; offset?: number }) {
    const where: string[] = []; const params: any[] = [];
    if (filter.userId) { where.push('r.user_id=?'); params.push(filter.userId); }
    if (filter.repId) { where.push('r.user_id=?'); params.push(filter.repId); }
    if (filter.type) { where.push('r.type=?'); params.push(filter.type); }
    if (filter.status) { where.push('r.status=?'); params.push(filter.status); }
    // The feed is capped at 300 rows; a range is the only way to see an older page of it.
    if (filter.from) { where.push('r.created_at>=?'); params.push(dayBounds(filter.from, config.timezone).start); }
    if (filter.to) { where.push('r.created_at<?'); params.push(dayBounds(filter.to, config.timezone).end); }
    const sql = `SELECT r.id, r.user_id AS userId, r.shift_id AS shiftId, r.type, r.title, r.body, r.customer, r.amount,
      r.lat, r.lng, r.accuracy, r.status, r.created_at AS createdAt, r.reviewed_at AS reviewedAt,
      u.name AS repName, u.color AS repColor
      FROM reports r JOIN users u ON u.id=r.user_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      -- Unreviewed first: the feed is capped, and a backlog of more than 300 reports used to hide
      -- the oldest ones forever, so the manager could never clear it.
      ORDER BY (r.status='new') DESC, r.created_at DESC LIMIT ? OFFSET ?`;
    // A range narrows the feed but never pages it: an office that worked a backlog of 400 reviews
    // still had the last hundred unreachable. `offset` is what makes the whole history reachable,
    // and the extra row the caller reads as `hasMore` is the difference between «this is all» and
    // «there is more» — which a screen that shows a count must not have to guess.
    const limit = Math.min(500, Math.max(1, Math.floor(filter.limit ?? 300)));
    const offset = Math.max(0, Math.floor(filter.offset ?? 0));
    return store.all(sql, ...params, limit + 1, offset);
  }
  let broadcastTimer: NodeJS.Timeout | undefined;
  let closing = false;
  function broadcast() {
    if (closing || broadcastTimer) return;
    broadcastTimer = setTimeout(() => { broadcastTimer = undefined; io.to('admins').emit('overview', overview()); }, 150);
  }

  io.use((socket, next) => {
    const user = sessionUser(store, socket.handshake.auth.token);
    if (!user || user.access_scope === 'warehouse') return next(new Error('Unauthorized'));
    socket.data.user = user;
    const session = store.get('SELECT expires_at FROM sessions WHERE token_hash=?', tokenHash(socket.handshake.auth.token));
    socket.data.expiresAt = session?.expires_at || Date.now();
    next();
  });
  io.on('connection', socket => {
    const user = socket.data.user;
    /*
     * A live socket outlives its own expiry when the session keeps sliding (the engineer's app
     * polls every fifteen seconds), so the timer re-reads the row instead of dropping a working
     * connection at the twelve-hour mark.
     */
    let expiryTimer: NodeJS.Timeout;
    const scheduleExpiry = () => {
      const delay = Math.max(1000, socket.data.expiresAt - Date.now());
      expiryTimer = setTimeout(() => {
        const session = store.get('SELECT expires_at FROM sessions WHERE token_hash=?', tokenHash(socket.handshake.auth.token));
        if (!session || Number(session.expires_at) <= Date.now()) { socket.disconnect(true); return; }
        socket.data.expiresAt = Number(session.expires_at);
        scheduleExpiry();
      }, delay);
      expiryTimer.unref();
    };
    scheduleExpiry();
    socket.once('disconnect', () => clearTimeout(expiryTimer));
    socket.join(`user:${user.id}`);
    if (user.role === 'admin') { socket.join('admins'); socket.emit('overview', overview()); }
    else socket.emit('shift', store.get('SELECT * FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', user.id) || null);
    /*
     * Connecting a socket is not a change to anything the rollup reads.
     *
     * Both this handler and `disconnect` used to call `invalidateKpis()` and `broadcast()`. Neither
     * is a write: distance, visits, reports and collections all come from the tables, and presence
     * is derived from the socket adapter and from `last_seen` when a request arrives. Clearing here
     * meant every open dashboard rebuilt the whole rollup — the expensive part, one query set per
     * rep — because a phone reconnected on a weak signal, and `broadcast()` then made every admin
     * recompute and repaint. On a rep with a flapping connection this repeated all day.
     *
     * The overview still reaches a new client: an admin is sent one on connect just above, and a
     * rep is sent his shift. Writes keep invalidating and broadcasting exactly as before.
     */
    socket.on('disconnect', () => {
      // A departure is not a data change either. The dashboard's «مفيش إشارة» state is computed
      // from `last_seen` and the adapter at request time, so it becomes right on the next poll
      // without every disconnecting phone clearing the cache.
    });
  });

  /*
   * Two audiences, two answers.
   *
   * This used to return the deployment's timezone, retention window, consent version and alert
   * thresholds to anyone who asked — no token, no session. Docker's healthcheck is the only caller
   * that needs no credentials, and all it needs is «is it up». The rest is configuration: the
   * timezone and the retention window say how the office keeps records, and the thresholds say how
   * long someone can go dark before an alert fires. None of that belongs to an anonymous caller.
   *
   * So liveness stays open and unchanged — `ok` is always there, and `/api/health` keeps answering
   * 200 so the container is not marked unhealthy during a deploy — and the details are added only
   * for a signed-in session. The dashboard reads `timezone` from here, so it keeps working: it sends
   * a token, as it does for every other call.
   */
  app.get('/api/health', (req, res) => {
    const details = requestToken(req) ? sessionUser(store, requestToken(req)!) : undefined;
    if (!details) { res.json({ ok: true }); return; }
    res.json({ ok: true, timezone: config.timezone, retentionDays: config.retentionDays, consentVersion: CONSENT_VERSION, staleGpsMinutes: config.staleGpsMinutes, idleReasonMinutes: config.idleReasonMinutes });
  });
  app.post('/api/auth/login', rateLimit({ ...config.loginRateLimit, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'محاولات دخول كثيرة. انتظر دقيقة.' } }), (req, res) => {
    const parsed = credentials.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'أدخل بريدًا إلكترونيًا صحيحًا وكلمة مرور.' }); return; }
    // See `lockedOutAccount`: freezing the manager's address lets anyone lock the office out.
    if (!lockedOutAccount(parsed.data.email) && loginIsFrozen(parsed.data.email)) {
      res.status(429).json({ error: 'محاولات دخول كثيرة على هذا الحساب. انتظر دقيقة أو اطلب من مدير المتابعة تغيير كلمة المرور.', code: 'ACCOUNT_THROTTLED' }); return;
    }
    const user = store.get('SELECT * FROM users WHERE email=? AND active=1', parsed.data.email);
    // Run scrypt even for unknown accounts to reduce account-enumeration timing differences.
    const dummy = '00000000000000000000000000000000:' + '00'.repeat(64);
    const valid = verifyPassword(parsed.data.password, user?.password_hash || dummy);
    if (!user || !valid) {
      noteLoginFailure(parsed.data.email);
      res.status(401).json({ error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة.' }); return;
    }
    const client = clientHint(req);
    if (client && user.role !== client) { res.status(403).json(clientRoleMismatch(client)); return; }
    /*
     * A second factor for the manager account, asked for after the password so a wrong password
     * never reveals whether two-factor is on. Reps are unaffected: a phone is already bound to one
     * device, and a field engineer typing a code before every shift was not worth it. Social
     * sign-in for a manager keeps the provider's own second factor, which is why this lives on the
     * password route only.
     */
    // The account's own confirmed secret takes precedence; the installation-wide one is the fallback
    // for the single account that predates per-account secrets. An unconfirmed secret is not enforced
    // — that would lock someone out in the middle of setting up their authenticator.
    const personalTotp = user.totp_secret && user.totp_confirmed_at ? String(user.totp_secret) : '';
    const totpSecret = personalTotp || config.adminTotpSecret;
    // Checked inside the session transaction below, not here: verifying first and creating the
    // session second let the same code sign in twice, which is exactly what a second factor exists
    // to prevent.
    const totpCode = user.role === 'admin' && totpSecret && typeof req.body?.code === 'string' ? String(req.body.code) : '';
    if (user.role === 'admin' && totpSecret && !totpCode.trim()) {
      res.status(401).json({ error: 'أدخل رمز المصادقة الثنائية من تطبيق المصادقة.', code: 'TOTP_REQUIRED' }); return;
    }
    if (user.approval_status === 'pending') { res.status(403).json({ error: 'حسابك بانتظار موافقة المدير — سيتم تفعيله قريبًا.', code: 'PENDING_APPROVAL' }); return; }
    if (user.approval_status === 'rejected') { res.status(403).json({ error: 'تم رفض حسابك — تواصل مع الإدارة.', code: 'REJECTED' }); return; }
    const result: { session?: ReturnType<typeof createSession>; user?: Record<string, any>; totp?: string } = {};
    store.transaction(() => {
      // A password reset, suspension or approval change can race a login in another process.
      const locked = store.get('SELECT * FROM users WHERE id=?', user.id);
      if (!locked || !locked.active || locked.password_hash !== user.password_hash || locked.role !== user.role
          || locked.approval_status === 'pending' || locked.approval_status === 'rejected') return;
      if (totpSecret) {
        // Burn the step and mint the session in one transaction: a code cannot open two sessions,
        // and a request that lost the race never reaches `createSession`.
        const consumed = consumeTotpCode(store, user.id, totpSecret, totpCode);
        if (consumed !== 'ok') { result.totp = consumed; return; }
      }
      result.session = createSession(store, user.id);
      result.user = locked;
      store.audit(user.id, 'auth.login');
    });
    if (result.totp) {
      noteLoginFailure(parsed.data.email);
      if (result.totp === 'replayed') {
        res.status(401).json({ error: 'الرمز ده استُخدم قبل كده — استنى الرمز اللي بعده.', code: 'TOTP_REPLAYED' });
        return;
      }
      res.status(401).json({ error: 'رمز المصادقة غير صحيح أو انتهت صلاحيته — جرّب الرمز الحالي.', code: 'TOTP_INVALID' });
      return;
    }
    if (!result.session || !result.user) { res.status(401).json({ error: 'بيانات الدخول أو حالة الحساب تغيرت. حاول تسجيل الدخول مرة أخرى.' }); return; }
    loginFailures.delete(parsed.data.email);
    setSessionCookie(req, res, result.user.role as 'admin' | 'rep', result.session.token, SESSION_MS);
    setSessionExpiryHeaders(res, result.session.expiresAt);
    res.json({ ...result.session, user: publicUser(result.user) });
  });

  /* ── Sign in with Google / Apple ────────────────────────────────────────────────
     The phone signs in with the provider's own SDK and posts the resulting ID token; the
     server verifies the signature and the claims, then issues the same session a password
     login would. Accounts are never created here: an unknown address gets a clear "ask your
     manager", because the app is an internal tool and a Google account is not a licence. */
  app.post('/api/auth/oauth', rateLimit({ ...config.loginRateLimit, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'محاولات دخول كثيرة. انتظر دقيقة.' } }), async (req, res) => {
    const parsed = oauthLogin.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'طلب تسجيل دخول غير صالح.' }); return; }
    const { provider, idToken, name } = parsed.data;
    const audiences = (provider === 'google' ? config.oauthGoogleClientIds : config.oauthAppleClientIds) ?? [];
    if (!audiences.length) { res.status(400).json({ error: 'تسجيل الدخول بـ' + (provider === 'google' ? 'Google' : 'Apple') + ' غير مفعّل على السيرفر.', code: 'OAUTH_DISABLED' }); return; }

    let identity;
    try {
      identity = await verifyIdToken(provider, idToken, { audiences });
    } catch (error) {
      if (error instanceof OauthError) { res.status(error.status).json({ error: error.message, code: error.code }); return; }
      throw error;
    }

    // A verified token may be exchanged exactly once. Replaying one used to mint a fresh session
    // with a fresh expiry on every request, so revoking sessions was a game of whack-a-mole against
    // whoever held a captured token for the rest of its hour.
    const alreadyUsed = store.get('SELECT 1 AS x FROM oauth_consumed_tokens_v1 WHERE token_digest=?', identity.tokenId);
    if (alreadyUsed) { res.status(409).json({ error: 'رمز الدخول ده استُخدم قبل كده. سجّل الدخول من جديد من التطبيق.', code: 'OAUTH_TOKEN_REUSED' }); return; }

    // Linked account first: Apple only returns the email on the very first authorization.
    const user = store.get('SELECT * FROM users WHERE oauth_provider=? AND oauth_subject=?', provider, identity.subject)
      || (identity.email ? store.get('SELECT * FROM users WHERE email=?', identity.email) : undefined);
    if (!user) {
      res.status(403).json({ error: 'مفيش حساب في الهلب جروب بالبريد ده. اطلب من مدير المتابعة يضيفك الأول.', code: 'ACCOUNT_NOT_FOUND' });
      return;
    }
    const client = clientHint(req);
    if (client && user.role !== client) { res.status(403).json(clientRoleMismatch(client)); return; }
    if (!user.active) { res.status(403).json({ error: 'الحساب متوقف — تواصل مع الإدارة.', code: 'ACCOUNT_DISABLED' }); return; }
    if (user.approval_status === 'pending') { res.status(403).json({ error: 'حسابك بانتظار موافقة المدير — سيتم تفعيله قريبًا.', code: 'PENDING_APPROVAL' }); return; }
    if (user.approval_status === 'rejected') { res.status(403).json({ error: 'تم رفض حسابك — تواصل مع الإدارة.', code: 'REJECTED' }); return; }
    if (user.oauth_subject && (user.oauth_provider !== provider || user.oauth_subject !== identity.subject)) {
      // The address is already tied to another Google/Apple account: refuse instead of
      // silently moving the link to whoever controls a matching address today.
      res.status(409).json({ error: 'الحساب ده مربوط بحساب ' + (String(user.oauth_provider) === 'apple' ? 'Apple' : 'Google') + ' تاني. كلّم مدير المتابعة يفكّ الربط.', code: 'ACCOUNT_LINKED' });
      return;
    }

    // Claim the token and issue its session as one step.
    //
    // This used to be a SELECT followed by `INSERT OR IGNORE`, which has two holes. Two requests
    // carrying the same id_token could both pass the SELECT before either INSERT landed, and both
    // were then given a session. And `OR IGNORE` hid the collision from the second one: it saw
    // success for an insert that changed nothing. Because the insert now runs inside the write
    // transaction, the digest's primary key is what decides the winner — the loser inserts zero
    // rows and is told the token was used, which is the truth.
    const result: { session?: ReturnType<typeof createSession>; reused?: boolean;
      linked?: { provider: string; subject: string } } = {};
    store.transaction(() => {
      const claimed = store.run('INSERT OR IGNORE INTO oauth_consumed_tokens_v1(token_digest,provider,user_id,issued_at,consumed_at) VALUES(?,?,?,?,?)',
        identity.tokenId, provider, user.id, identity.issuedAt, Date.now());
      if (!Number((claimed as { changes?: number })?.changes)) { result.reused = true; return; }
      // Linking happens here rather than before the claim so a refused replay cannot rewrite
      // which provider account this user is tied to.
      if (!user.oauth_subject) {
        store.run('UPDATE users SET oauth_provider=?, oauth_subject=? WHERE id=?', provider, identity.subject, user.id);
        if (name && !user.name) store.run('UPDATE users SET name=? WHERE id=?', name, user.id);
      }
      result.session = createSession(store, user.id);
      store.audit(user.id, `auth.login.${provider}`);
    });
    if (result.reused || !result.session) {
      res.status(409).json({ error: 'رمز الدخول ده استُخدم قبل كده. سجّل الدخول من جديد من التطبيق.', code: 'OAUTH_TOKEN_REUSED' });
      return;
    }
    const session = result.session;
    setSessionCookie(req, res, user.role as 'admin' | 'rep', session.token, SESSION_MS);
    setSessionExpiryHeaders(res, session.expiresAt);
    res.json({ ...session, user: publicUser(store.get('SELECT * FROM users WHERE id=?', user.id)!) });
  });

  /* Which social buttons the app is allowed to show — the server is the only one that knows
     whether it can verify those tokens, so the app asks instead of guessing from a build flag. */
  app.get('/api/auth/providers', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({
      google: ((config.oauthGoogleClientIds ?? []) as string[]).length > 0,
      apple: ((config.oauthAppleClientIds ?? []) as string[]).length > 0,
    });
  });
  // Do not accept social tokens until their signature, issuer and audience are verified.
  // Decoding a JWT alone lets anyone impersonate an existing account.
  app.post('/api/auth/social', (_req, res) => {
    res.status(503).json({ error: 'تسجيل الدخول بـ Google وApple غير مفعّل حالياً.', code: 'SOCIAL_LOGIN_UNAVAILABLE' });
  });
  app.patch('/api/reps/:id/approval', adminOnly, (req, res) => {
    const parsed = z.object({ status: z.enum(['approved', 'rejected', 'pending']) }).strict().safeParse(req.body);
    const user = store.get("SELECT * FROM users WHERE id=? AND role='rep'", String(req.params.id));
    if (!parsed.success || !user) { res.status(400).json({ error: 'بيانات الموافقة غير صحيحة.' }); return; }
    let previousStatus = '', missing = false;
    store.transaction(() => {
      const locked = store.get("SELECT approval_status FROM users WHERE id=? AND role='rep'", user.id);
      if (!locked) { missing = true; return; }
      previousStatus = String(locked.approval_status || 'approved');
      store.run('UPDATE users SET approval_status=? WHERE id=?', parsed.data.status, user.id);
      if (parsed.data.status !== 'approved') store.run('DELETE FROM sessions WHERE user_id=?', user.id);
      store.audit(res.locals.user.id, 'rep.approval', { repId: user.id, status: parsed.data.status });
    });
    if (missing) { res.status(404).json({ error: 'المهندس غير موجود.' }); return; }
    if (parsed.data.status !== 'approved') io.in(`user:${user.id}`).disconnectSockets(true);
    if (previousStatus !== parsed.data.status) {
      const message = parsed.data.status === 'approved'
        ? 'تم تفعيل حسابك. يمكنك تسجيل الدخول ومتابعة عملك.'
        : parsed.data.status === 'rejected' ? 'تم تحديث حالة حسابك. تواصل مع مدير المتابعة.' : 'حسابك بانتظار مراجعة الإدارة.';
      notifyUser(user.id, 'تحديث حالة الحساب', message, { type: 'account_status', status: parsed.data.status });
    }
    invalidateKpis(); broadcast();
    res.json({ user: publicUser(store.get('SELECT * FROM users WHERE id=?', user.id)!) });
  });
  /*
   * The password rules travel with the session, not with one screen.
   *
   * `GET /api/staff` published the admin minimum and «حسابات المكتب» used it, but the answers for
   * an engineer's password — and for the manager's own — were three separate literals in three
   * screens. A deployment that changed the rule would have had one screen quoting the server and
   * three quoting the old number, which is what the operator would notice first.
   *
   * Sent as the rule that applies to *this* caller: a manager is held to a longer password than
   * an engineer, and the screen he is typing into should say so before he submits.
   */
  app.get('/api/auth/me', auth, (_req, res) => {
    const user = res.locals.user;
    const required = user.role === 'admin' ? MIN_ADMIN_PASSWORD_LENGTH : MIN_REP_PASSWORD_LENGTH;
    res.json({ user: publicUser(user), passwordPolicy: { minimumLength: required, adminMinimumLength: MIN_ADMIN_PASSWORD_LENGTH, repMinimumLength: MIN_REP_PASSWORD_LENGTH } });
  });
  // The manager creates accounts with a password they chose; the owner must be able to replace
  // it without asking anyone to edit the database by hand.
  const passwordChangeSchema = z.object({
    currentPassword: z.string().min(1).max(200),
    newPassword: z.string().min(Math.min(MIN_REP_PASSWORD_LENGTH, MIN_ADMIN_PASSWORD_LENGTH)).max(200),
  }).strict();
  app.post('/api/me/password', auth, (req, res) => {
    const parsed = passwordChangeSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'كلمة المرور الجديدة قصيرة — ١٠ أحرف على الأقل.', code: 'PASSWORD_TOO_SHORT' }); return; }
    const user = res.locals.user;
    /*
     * A wrong current password here counts against the account, exactly as a wrong password at the
     * login form does.
     *
     * This route authenticated the caller and then let it guess the current password with no limit
     * at all: a stolen session — or a shared phone left signed in — could try passwords for as long
     * as it liked, and the login limiter never saw a thing because the caller never logged in again.
     * That made the one place a password is checked the easiest place to crack it.
     *
     * The same counter and the same window are used, so the two routes cannot disagree about how
     * many failures an account has, and a successful change clears it like a successful sign-in.
     */
    if (loginIsFrozen(user.email)) {
      res.status(429).json({ error: 'محاولات كثيرة على كلمة المرور. انتظر دقيقة ثم أعد المحاولة.', code: 'ACCOUNT_THROTTLED' }); return;
    }
    if (!verifyPassword(parsed.data.currentPassword, user.password_hash)) {
      noteLoginFailure(user.email);
      res.status(403).json({ error: 'كلمة المرور الحالية غير صحيحة.', code: 'WRONG_PASSWORD' }); return;
    }
    // Deliberately *not* cleared here. A successful change proves the caller knew the old password,
    // but it is also the one move an attacker holding a session would make, and clearing here would
    // hand him a fresh budget of guesses on the next request. The failure window expires on its own.
    if (parsed.data.newPassword === parsed.data.currentPassword) {
      res.status(400).json({ error: 'اختر كلمة مرور مختلفة عن الحالية.', code: 'SAME_PASSWORD' }); return;
    }
    if (user.role === 'admin' && parsed.data.newPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
      res.status(400).json({ error: `كلمة مرور المدير ${MIN_ADMIN_PASSWORD_LENGTH} حرفًا على الأقل.`, code: 'PASSWORD_TOO_SHORT' }); return;
    }
    const newHash = hashPassword(parsed.data.newPassword);
    let changed = false;
    store.transaction(() => {
      // A password reset or session revocation may have happened since authentication.
      const locked = store.get('SELECT password_hash FROM users WHERE id=?', user.id);
      if (!locked || locked.password_hash !== user.password_hash || !store.get('SELECT 1 FROM sessions WHERE user_id=? AND token_hash=?', user.id, res.locals.tokenHash)) return;
      store.run('UPDATE users SET password_hash=? WHERE id=?', newHash, user.id);
      // Every other device is signed out in the same commit as the password and audit.
      store.run('DELETE FROM sessions WHERE user_id=? AND token_hash<>?', user.id, res.locals.tokenHash);
      store.audit(user.id, 'auth.password_change');
      changed = true;
    });
    if (!changed) { res.status(409).json({ error: 'تغيرت كلمة المرور أو الجلسة أثناء الطلب. سجّل الدخول مجددًا.', code: 'PASSWORD_CHANGED' }); return; }
    // A live socket keeps its identity from the handshake, so deleting the row is not enough.
    io.in(`user:${user.id}`).disconnectSockets(true);
    res.json({ ok: true });
  });
  app.post('/api/auth/logout', auth, (req, res) => {
    store.transaction(() => {
      if (res.locals.user.role === 'rep') endShift(res.locals.user.id);
      // Logging out must stop notifications on the old phone before another person can use it.
      store.run('DELETE FROM push_tokens WHERE user_id=?', res.locals.user.id);
      store.run('DELETE FROM sessions WHERE token_hash=?', res.locals.tokenHash);
      store.audit(res.locals.user.id, 'auth.logout');
    });
    clearSessionCookies(req, res);
    io.in(`user:${res.locals.user.id}`).disconnectSockets(true);
    invalidateKpis(); broadcast();
    res.json({ ok: true });
  });
  // ---- Public privacy policy: both app stores require a reachable URL for it ----
  // Account lifecycle lives in its own module: the two public pages the stores require, and erasure
  // from inside the app with its last-manager rule and its outliving audit trail.
  mountAccountRoutes(app, {
    store, config, auth,
    endShift,
    disconnectUser: id => { io.in(`user:${id}`).disconnectSockets(true); },
    invalidateDistanceForUser,
    refreshCaches: () => { invalidateKpis(); broadcast(); },
  });

  app.get('/api/overview', adminOnly, (_req, res) => res.json(overview()));
  app.get('/api/reps', adminOnly, (_req, res) => res.json({ reps: overview().reps }));
  app.post('/api/reps', adminOnly, (req, res) => {
    const parsed = newRep.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'راجع الاسم والبريد وكلمة المرور (١٠ أحرف على الأقل)، واكتب منطقة المهندس.' }); return; }
    const data = parsed.data;
    if (store.get('SELECT id FROM users WHERE email=?', data.email)) { res.status(409).json({ error: 'البريد الإلكتروني مستخدم بالفعل.' }); return; }
    const id = randomUUID();
    const usedColors = store.all("SELECT color FROM users WHERE role='rep' AND id<>?", DELETED_REP_ID).map(row => String(row.color || ''));
    store.run('INSERT INTO users(id,name,email,password_hash,role,phone,region,color,created_at) VALUES (?,?,?,?,?,?,?,?,?)', id, data.name, data.email, hashPassword(data.password), 'rep', data.phone, data.region, nextRepColor(usedColors), Date.now());
    store.audit(res.locals.user.id, 'rep.create', { repId: id });
    invalidateKpis(); broadcast();
    res.status(201).json({ user: publicUser(store.get('SELECT * FROM users WHERE id=?', id)!) });
  });
  app.patch('/api/reps/:id', adminOnly, (req, res) => {
    // name and region join active: the customer book is divided by place, and «ده مهندس طنطا» is only a
    // fact once somebody writes طنطا under his name. Being able to correct that without deleting the
    // account is what makes the area workbench usable. Only the keys that were sent are written.
    const parsed = z.object({
      active: z.boolean().optional(),
      name: z.string().trim().min(2, 'الاسم قصير.').max(80).optional(),
      region: z.string().trim().min(1).max(80).optional(),
    }).strict().refine(value => Object.keys(value).length > 0, { message: 'مفيش حاجة تتغير.' }).safeParse(req.body ?? {});
    const user = store.get("SELECT * FROM users WHERE id=? AND role='rep'", String(req.params.id));
    if (!parsed.success || !user) { res.status(400).json({ error: 'بيانات المهندس أو الحالة غير صحيحة.' }); return; }
    const sets: string[] = []; const params: Array<string | number> = [];
    for (const key of ['name', 'region'] as const) {
      const value = parsed.data[key];
      if (value === undefined) continue;
      sets.push(key + '=?'); params.push(value);
    }
    if (parsed.data.active !== undefined) { sets.push('active=?'); params.push(Number(parsed.data.active)); }
    store.transaction(() => {
      store.run('UPDATE users SET ' + sets.join(', ') + ' WHERE id=?', ...params, user.id);
      if (parsed.data.active === false) {
        endShift(user.id);
        store.run('DELETE FROM sessions WHERE user_id=?', user.id);
      }
      store.audit(res.locals.user.id, parsed.data.active === undefined ? 'rep.update' : (parsed.data.active ? 'rep.enable' : 'rep.disable'),
        { repId: user.id, fields: Object.keys(parsed.data) });
    });
    if (parsed.data.active === false) io.in(`user:${user.id}`).disconnectSockets(true);
    invalidateKpis(); broadcast();
    res.json({ user: publicUser(store.get('SELECT * FROM users WHERE id=?', user.id)!) });
  });
  /**
   * What removing an engineer would erase, counted before anyone clicks.
   *
   * A delete button that says «متأكد؟» without saying how much it takes is a button that gets
   * clicked by accident. The register is the company's record of the field, so the manager is
   * shown the shifts, fixes, visits and reports that live under this account first.
   */
  app.get('/api/reps/:id/impact', adminOnly, (req, res) => {
    const user = store.get("SELECT id, name, email, active FROM users WHERE id=? AND role='rep'", String(req.params.id));
    if (!user) { res.status(404).json({ error: 'المهندس غير موجود.' }); return; }
    const count = (sql: string, ...params: any[]) => Number(store.get(sql, ...params)?.c || 0);
    const openShift = store.get('SELECT started_at FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', user.id);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      name: user.name, email: user.email,
      shifts: count('SELECT COUNT(*) AS c FROM shifts WHERE user_id=?', user.id),
      locations: count('SELECT COUNT(*) AS c FROM locations WHERE user_id=?', user.id),
      visits: count('SELECT COUNT(*) AS c FROM visits WHERE user_id=?', user.id),
      openVisits: count("SELECT COUNT(*) AS c FROM visits WHERE user_id=? AND status='open'", user.id),
      orders: count('SELECT COUNT(*) AS c FROM orders WHERE user_id=?', user.id),
      pendingOrders: count("SELECT COUNT(*) AS c FROM orders o WHERE o.user_id=? AND o.status IN ('sent','priced') AND NOT EXISTS(SELECT 1 FROM office_sales_v1 s WHERE s.order_id=o.id) AND NOT EXISTS(SELECT 1 FROM cancelled_orders_v1 c WHERE c.order_id=o.id)", user.id),
      reports: count("SELECT COUNT(*) AS c FROM reports WHERE user_id=? AND NOT (type='collection' AND amount>0)", user.id),
      // Money rows are not «تقارير»: the confirm step must name them, or the manager agrees to
      // a smaller number than he removes.
      collectionReceipts: count("SELECT COUNT(*) AS c FROM reports WHERE user_id=? AND type='collection' AND amount>0", user.id),
      collectionAmount: Number(store.get("SELECT COALESCE(SUM(amount),0) AS s FROM reports WHERE user_id=? AND type='collection' AND amount>0", user.id)?.s || 0) / 100,
      dailyReports: count('SELECT COUNT(*) AS c FROM daily_reports WHERE user_id=?', user.id),
      idleReports: count('SELECT COUNT(*) AS c FROM idle_reports WHERE user_id=?', user.id),
      trackingNow: !!openShift,
    });
  });
  /**
   * The manager's erasure button: a test account left over from setup, or an engineer whose data
   * has to leave with the phone he no longer holds.
   *
   * `confirm` is required so a stale page or replay cannot do this on its own. Shifts, fixes,
   * visits, reports and justifications are erased; company orders and their author name remain.
   * «أوقف الحساب» (`active=0`) remains the option that also keeps field history.
   *
   * The audit row survives on purpose, and holds the account id and the counts, not his name or
   * address: that a deletion happened is a fact about the installation, not personal data.
   */
  const deleteRepSchema = z.object({ confirm: z.literal(true) }).strict();
  app.delete('/api/reps/:id', adminOnly, (req, res) => {
    const parsed = deleteRepSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'أكّد الحذف قبل تنفيذها.', code: 'CONFIRM_REQUIRED' }); return; }
    // The reserved row owns the approved collections of every deleted account. It looks like an
    // ordinary engineer to this route — role 'rep', no sessions — and deleting it would hit the same
    // RESTRICT that made deletion fail in the first place, but as a 500 during an ordinary click.
    if (String(req.params.id) === DELETED_REP_ID) {
      res.status(409).json({ error: 'الحساب المحجوز لحفظ سجلات الحسابات المحذوفة لا يُحذف.', code: 'RESERVED_ACCOUNT' }); return;
    }
    const user = store.get("SELECT * FROM users WHERE id=? AND role='rep'", String(req.params.id));
    if (!user) {
      // An address that exists but is not an engineer is a wrong click, not a missing account.
      const other = store.get('SELECT role FROM users WHERE id=?', String(req.params.id));
      res.status(other ? 409 : 404).json({
        error: other ? 'حسابات المديرين لا تُحذف من لوحة الفريق — احذفها من إعداد السيرفر.' : 'المهندس غير موجود.',
        code: other ? 'NOT_A_REP' : 'REP_NOT_FOUND',
      });
      return;
    }
    const removed = {
      shifts: Number(store.get('SELECT COUNT(*) AS c FROM shifts WHERE user_id=?', user.id)?.c || 0),
      visits: Number(store.get('SELECT COUNT(*) AS c FROM visits WHERE user_id=?', user.id)?.c || 0),
      orders: 0,
      reports: Number(store.get("SELECT COUNT(*) AS c FROM reports WHERE user_id=? AND NOT (type='collection' AND amount>0)", user.id)?.c || 0),
      collectionReceipts: Number(store.get("SELECT COUNT(*) AS c FROM reports WHERE user_id=? AND type='collection' AND amount>0", user.id)?.c || 0),
      dailyReports: Number(store.get('SELECT COUNT(*) AS c FROM daily_reports WHERE user_id=?', user.id)?.c || 0),
      // Counted here so the manager sees it before confirming: this used to be erased by a CASCADE
      // the preview never mentioned, so the number he agreed to was smaller than what he removed.
      fieldCollections: Number(store.get('SELECT COUNT(*) AS c FROM field_collections_v1 WHERE rep_id=?', user.id)?.c || 0),
    };
    const retained = { orders: 0 };
    // Approved collections are the paperwork behind real receipts. Refuse rather than erase them:
    // the office can deactivate the account («أوقف الحساب»), which keeps that history.
    const approvedCollections = Number(store.get(
      "SELECT COUNT(*) AS c FROM field_collections_v1 WHERE rep_id=? AND status='approved'", user.id)?.c || 0);
    // A `reports` row with type='collection' and a positive amount is a receipt, not a field
    // log. It is money the office files in the monthly register and hands to the accountant.
    // The endpoint that wrote these was closed (FIELD_COLLECTION_DISABLED), but production
    // databases still carry the rows — and `reports.user_id` is ON DELETE CASCADE, so deleting
    // the account erased the money silently. The deletion preview counted them as «تقارير»
    // and never said a pound was attached. Same rule as the approved field collections above:
    // refuse and offer «أوقف الحساب», which keeps the ledger intact.
    const legacyCollections = Number(store.get(
      "SELECT COUNT(*) AS c FROM reports WHERE user_id=? AND type='collection' AND amount>0", user.id)?.c || 0);
    if (approvedCollections > 0 || legacyCollections > 0) {
      res.status(409).json({
        error: `الحساب ده وراه ${approvedCollections + legacyCollections} إيصال تحصيل بيمثل فلوس في السجل المالي. أوقف الحساب بدل حذفه عشان السجل يفضل سليم.`,
        code: 'REP_HAS_APPROVED_COLLECTIONS', approvedCollections, legacyCollections,
      });
      return;
    }
    store.transaction(() => {
      // Count while holding the same write lock as the deletion.
      retained.orders = Number(store.get('SELECT COUNT(*) AS c FROM orders WHERE user_id=?', user.id)?.c || 0);
      // Pending and rejected requests are erased with the account: they never became money, and a
      // RESTRICT foreign key would otherwise make every engineer with any history undeletable.
      // Approved ones were refused above, so nothing with a receipt is in this path.
      store.run("DELETE FROM field_collections_v1 WHERE rep_id=? AND status<>'approved'", user.id);
      // Stop the stopwatch before the row goes: a shift left open for a deleted account would keep
      // the cleanup sweeping an id nobody can sign in with any more.
      endShift(user.id);
      store.run('DELETE FROM sessions WHERE user_id=?', user.id);
      store.run('UPDATE orders SET rep_name_snapshot=? WHERE user_id=?', user.name, user.id);
      store.run('DELETE FROM users WHERE id=?', user.id);
      store.run('INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES (?,?,?,?)',
        String(res.locals.user.id), 'rep.delete', Date.now(), JSON.stringify({ repId: user.id, ...removed, retainedOrders: retained.orders }));
    });
    io.in(`user:${user.id}`).disconnectSockets(true);
    invalidateDistanceForUser(String(user.id));
    invalidateKpis(); broadcast();
    res.json({ ok: true, removed, retained });
  });

  app.get('/api/reps/:id/route', auth, (req, res) => {
    const id = String(req.params.id);
    if (res.locals.user.role !== 'admin' && res.locals.user.id !== id) { res.status(403).json({ error: 'يمكنك عرض مسارك فقط.' }); return; }
    const date = typeof req.query.date === 'string' ? req.query.date : localDate(config.timezone);
    let bounds;
    try { bounds = dayBounds(date, config.timezone); } catch { res.status(400).json({ error: 'التاريخ غير صحيح.' }); return; }
    if (!store.get("SELECT id FROM users WHERE id=? AND role='rep'", id)) { res.status(404).json({ error: 'المهندس غير موجود.' }); return; }
    const requested = Number(req.query.maxPoints);
    const maxPoints = Number.isFinite(requested) ? Math.min(5000, Math.max(200, Math.round(requested))) : ROUTE_MAX_POINTS;
    const rows = store.all(`SELECT point_id AS id,lat,lng,accuracy,speed,heading,battery,recorded_at AS recordedAt,received_at AS receivedAt,source,shift_id AS shiftId
      FROM locations WHERE user_id=? AND recorded_at>=? AND recorded_at<? ORDER BY recorded_at, received_at LIMIT 20001`, id, bounds.start, bounds.end);
    const truncated = rows.length > 20000;
    const all = (truncated ? rows.slice(0, 20000) : rows) as unknown as GeoPoint[];
    // The trail is drawn, never recomputed client-side: a full day at one fix per second is
    // ~28k points (≈5 MB). Distance still uses every point; only the polyline is thinned.
    const points = all.length > maxPoints ? thinPolyline(all, maxPoints) : all;
    res.json({
      date, timezone: config.timezone, points, pointCount: all.length,
      sampled: points.length < all.length, truncated,
      distanceMeters: Math.round(distanceMeters(all)),
    });
  });
  app.get('/api/me/shift', repOnly, (req, res) => {
    // The phone polls this every fifteen seconds while the app is open, so the poll is already a
    // liveness ping: it proves the device reached the server even when it could not produce a fix.
    // Read it as presence rather than adding a new endpoint (and a new timer to the app), and stamp
    // at most once per 20 s so a chatty client cannot turn every poll into a write.
    const seenAt = Date.now();
    if (seenAt - Number(res.locals.user.last_seen || 0) > 20000) store.run('UPDATE users SET last_seen=? WHERE id=?', seenAt, res.locals.user.id);
    // What the phone is still holding rides the same poll: an old app sends no `outbox` and is left
    // alone, and a malformed one is ignored rather than failing the poll the app depends on.
    recordOutbox(res.locals.user.id, req.query as Record<string, unknown>);
    const shift = store.get('SELECT * FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', res.locals.user.id);
    // The engineer app polls this every fifteen seconds and only reads `shift`, so it asks for
    // `?snapshot=0`; the snapshot walks the whole day's fixes and is kept for API consumers.
    const snapshot = req.query.snapshot === '0' ? undefined : repSnapshot(res.locals.user);
    res.json({ shift: shift || null, snapshot, consentVersion: CONSENT_VERSION });
  });
  const deviceTaken = (owner: string) =>
    `هذا الحساب مرتبط بهاتف آخر (${owner.slice(0, 8)}…). تواصل مع المدير لإعادة الربط.`;
  /**
   * Binds the account to the first phone that starts a shift.
   *
   * The first write is conditional, so two phones that race the very first start cannot both
   * believe they own the account: whoever loses the update is told to ask the manager instead
   * of taking the account over silently.
   */
  const bindDevice = (user: any, deviceId: string): string | null => {
    const existing = String(user.device_id || '').trim();
    if (!existing) {
      store.run("UPDATE users SET device_id=? WHERE id=? AND (device_id IS NULL OR device_id='')", deviceId, user.id);
      const owner = String(store.get('SELECT device_id FROM users WHERE id=?', user.id)?.device_id || '').trim();
      return owner === deviceId ? null : deviceTaken(owner);
    }
    if (existing !== deviceId) return deviceTaken(existing);
    return null;
  };
  app.post('/api/shifts/start', repOnly, (req, res) => {
    const parsed = startShiftSchema.safeParse(req.body);
    if (!parsed.success) {
      const hasLocation = req.body && typeof req.body.location === 'object' && req.body.location !== null;
      const gpsIssue = parsed.error.issues.some(issue => issue.path[0] === 'location');
      const hasDevice = req.body && typeof req.body.deviceId === 'string' && req.body.deviceId.trim().length >= 3;
      if (!hasLocation || gpsIssue) {
        res.status(422).json({
          error: hasLocation ? 'إشارة GPS غير صالحة أو دقتها أضعف من ١٢٠ مترًا. انتظر حتى تثبت الإشارة.' : 'GPS مطلوب — فعّل الموقع وامنح الإذن قبل بدء الوردية.',
          code: 'GPS_REQUIRED', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })),
        }); return;
      }
      if (!hasDevice) { res.status(422).json({ error: 'الجهاز غير موثّق — أرسل معرّف الهاتف.', code: 'DEVICE_REQUIRED', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) }); return; }
      res.status(400).json({ error: 'بيانات بدء الوردية غير صحيحة.', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) }); return;
    }
    const deviceErr = bindDevice(res.locals.user, parsed.data.deviceId);
    if (deviceErr) { res.status(403).json({ error: deviceErr, code: 'DEVICE_MISMATCH' }); return; }
    let shift = store.get('SELECT * FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', res.locals.user.id);
    if (!shift) {
      const id = randomUUID(), now = Date.now();
      store.transaction(() => {
        // A concurrent start can commit after the preflight read. Reuse that shift instead of
        // creating two open shifts and splitting the phone's queued points between them.
        shift = store.get('SELECT * FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', res.locals.user.id);
        if (shift) return;
        store.run('INSERT INTO shifts(id,user_id,started_at,consent_version,consent_at,device_id,device_name,start_lat,start_lng,start_accuracy) VALUES (?,?,?,?,?,?,?,?,?,?)',
          id, res.locals.user.id, now, CONSENT_VERSION, now, parsed.data.deviceId, parsed.data.deviceName || '', parsed.data.location.lat, parsed.data.location.lng, parsed.data.location.accuracy ?? null);
        store.run(`INSERT INTO locations(point_id,user_id,shift_id,lat,lng,accuracy,speed,heading,battery,recorded_at,received_at,source)
          VALUES (?,?,?,?,?,?,NULL,NULL,NULL,?,?,'gps')`, randomUUID(), res.locals.user.id, id, parsed.data.location.lat, parsed.data.location.lng, parsed.data.location.accuracy ?? null, now, now);
        store.run('UPDATE users SET last_seen=? WHERE id=?', now, res.locals.user.id);
        /*
         * No coordinates and no device id in the trail.
         *
         * This row used to carry `lat`, `lng` and `deviceId`, and the audit log has no retention
         * cutoff — so a full history of where each engineer started every shift, and which handset
         * he used, was kept forever and outlived the deletion of his account. The shift itself
         * already records the device, and the location table already records the fix under the
         * retention window; the trail only has to say that the shift started and under which
         * consent. Anything that has to age out belongs in a table that ages out.
         */
        store.audit(res.locals.user.id, 'shift.start', { consentVersion: CONSENT_VERSION });
        shift = store.get('SELECT * FROM shifts WHERE id=?', id);
      });
    }
    invalidateKpis(); broadcast();
    res.json({ shift });
  });
  // The phone names the justification so a lost reply can be retried: the same ID is the same
  // stop, and a retry must not file a second «سكون» row. `id` is optional only so an older APK
  // that never sent one keeps working until it is updated.
  const idleSchema = z.object({ id: z.uuid().optional(), reason: z.string().trim().min(5).max(1000), location: gpsLocation, deviceId: z.string().trim().min(3).max(120) }).strict();
  app.post('/api/shifts/idle', repOnly, (req, res) => {
    const parsed = idleSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'سبب الوقوف مطلوب مع الموقع — لا يمكن ترك الحقل فارغًا.', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) }); return; }
    const deviceErr = bindDevice(res.locals.user, parsed.data.deviceId);
    if (deviceErr) { res.status(403).json({ error: deviceErr, code: 'DEVICE_MISMATCH' }); return; }
    const shift = store.get('SELECT * FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', res.locals.user.id);
    const now = Date.now();
    const lastLoc = store.get('SELECT recorded_at FROM locations WHERE user_id=? ORDER BY recorded_at DESC LIMIT 1', res.locals.user.id);
    let idleMinutes = lastLoc ? Math.round((now - Number(lastLoc.recorded_at)) / 60000) : 0;
    const parsedId = parsed.data.id;
    let id = parsedId ?? randomUUID(), duplicate = false;
    if (parsedId) {
      // Identity, validation and insertion share the write lock: a concurrent retry cannot read
      // «nothing yet» and insert a second row for the same justification.
      try { store.transaction(() => {
        const old = store.get('SELECT * FROM idle_reports WHERE id=?', parsedId);
        if (old) {
          // The justification is what the engineer wrote: the same ID with the same reason is the
          // same stop, retried, even though the phone re-read its position a few metres away.
          // Comparing coordinates here rejected the honest retry and left the office with an
          // unexplained silence. A rewritten reason is a different record and is refused, and so
          // is an ID that belongs to another engineer or another phone.
          const same = old.user_id === res.locals.user.id && old.reason === parsed.data.reason
            && old.device_id === parsed.data.deviceId;
          if (!same) throw Object.assign(new Error('المعرّف ده مستخدم لتبرير سكون تاني ببيانات مختلفة. التبرير الجديد لم يُسجّل؛ حدّث الشاشة وأعد المحاولة.'), { idleGate: true, statusCode: 409, code: 'IDLE_REPORT_IN_USE' });
          duplicate = true; return;
        }
        store.run('INSERT INTO idle_reports(id,user_id,shift_id,lat,lng,accuracy,reason,duration_minutes,device_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
          id, res.locals.user.id, shift?.id ?? null, parsed.data.location.lat, parsed.data.location.lng, parsed.data.location.accuracy ?? null, parsed.data.reason, idleMinutes, parsed.data.deviceId, now);
        // The reason is free text a person typed, and it is already stored in `idle_reports`, which
        // the retention sweep deletes. Copying it here put it beyond that window forever.
        store.audit(res.locals.user.id, 'shift.idle_report', { idleMinutes });
      }); } catch (error) {
        if ((error as { idleGate?: boolean })?.idleGate) { const e = error as { statusCode: number; message: string; code: string }; res.status(e.statusCode).json({ error: e.message, code: e.code }); return; }
        throw error;
      }
      // A retry confirms the row already stored, including the silence it measured then.
      const stored = store.get('SELECT duration_minutes FROM idle_reports WHERE id=?', parsedId);
      idleMinutes = Number(stored?.duration_minutes ?? idleMinutes);
      // The manager's «سكون بدون تبرير» alert is derived from the overview, so a stored
      // justification has to be pushed. A retry is the same justification: it answers the phone
      // and nothing more, or one stop would repaint the office twice.
      if (!duplicate) { invalidateKpis(); broadcast(); }
      res.status(duplicate ? 200 : 201).json({ id, idleMinutes, duplicate });
      return;
    }
    store.run('INSERT INTO idle_reports(id,user_id,shift_id,lat,lng,accuracy,reason,duration_minutes,device_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, res.locals.user.id, shift?.id ?? null, parsed.data.location.lat, parsed.data.location.lng, parsed.data.location.accuracy ?? null, parsed.data.reason, idleMinutes, parsed.data.deviceId, now);
    store.audit(res.locals.user.id, 'shift.idle_report', { idleMinutes });
    // The same push the identified branch above makes, and for the same reason: the manager's
    // «سكون بدون تبرير» alert is derived from the overview, so a stop filed without an ID used to
    // clear the alert on the phone while the office kept showing it until someone reloaded.
    invalidateKpis(); broadcast();
    res.status(201).json({ id, idleMinutes, duplicate });
  });
  app.post('/api/shifts/stop', repOnly, (req, res) => {
    // Older clients sent no ID; retain their behavior until every phone is updated. New clients
    // name the shift they intend to stop so a delayed request cannot stop a subsequent shift.
    const parsed = z.object({ shiftId: z.uuid().optional() }).strict().safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'بيانات إنهاء الوردية غير صحيحة.' }); return; }
    const shiftId = parsed.data.shiftId;
    const state: { result: 'stopped' | 'duplicate' | 'changed' | 'missing' } = { result: 'stopped' };
    store.transaction(() => {
      if (shiftId) {
        const requested = store.get('SELECT id,ended_at FROM shifts WHERE id=? AND user_id=?', shiftId, res.locals.user.id);
        if (!requested) { state.result = 'missing'; return; }
        const current = store.get('SELECT id FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', res.locals.user.id);
        if (current && current.id !== shiftId) { state.result = 'changed'; return; }
        if (requested.ended_at !== null) { state.result = 'duplicate'; return; }
      }
      endShift(res.locals.user.id);
    });
    if (state.result === 'missing') { res.status(404).json({ error: 'الوردية المطلوبة غير موجودة.' }); return; }
    if (state.result === 'changed') { res.status(409).json({ error: 'الوردية اتغيرت؛ حدّث الشاشة وراجع الوردية الحالية قبل إيقافها.', code: 'SHIFT_CHANGED' }); return; }
    if (state.result === 'stopped') broadcast();
    res.json(shiftId ? { ok: true, shiftId, duplicate: state.result === 'duplicate' } : { ok: true });
  });
  app.post('/api/presence', repOnly, (req, res) => {
    store.run('UPDATE users SET last_seen=? WHERE id=?', Date.now(), res.locals.user.id);
    if (!recordOutbox(res.locals.user.id, req.query as Record<string, unknown>)) { res.status(400).json({ error: 'بيانات غير صالحة.' }); return; }
    broadcast();
    res.json({ ok: true });
  });
  app.post('/api/locations', repOnly, locationLimiter, (req, res) => {
    const parsed = batchSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'بيانات الموقع غير صالحة.', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) }); return; }
    const now = Date.now(), cutoff = now - config.retentionDays * 86400000;
    let accepted = 0, duplicates = 0;
    let refused: Array<{ id: string; code: string }> = [];
    const historicalFixes: number[] = [];
    let skewMinutes = 0;
    try { store.transaction(() => {
      // Validate identity before time/shift checks. A previously accepted raw request can have
      // been clock-corrected on first receipt, and the shift may since have ended. Recalculating
      // its timestamp before detecting a retry incorrectly rejects a confirmed point. The read,
      // validation and insertion share the write lock so a concurrent change cannot invalidate it.
      const existingFor = (id: string) => store.get(`SELECT l.*, r.request_hash FROM locations l LEFT JOIN location_requests_v1 r
        ON r.user_id=l.user_id AND r.point_id=l.point_id WHERE l.user_id=? AND l.point_id=?`, res.locals.user.id, id);
      const hash = (p: typeof parsed.data.points[number]) => createHash('sha256').update(JSON.stringify(p)).digest('hex');
      const matches = (p: typeof parsed.data.points[number], old: Record<string, any>) => old.request_hash ? old.request_hash === hash(p)
        : old.shift_id === p.shiftId && old.lat === p.lat && old.lng === p.lng
          && old.accuracy === p.accuracy && old.speed === p.speed && old.heading === p.heading
          && old.battery === p.battery && old.recorded_at === p.recordedAt;
      const fresh: typeof parsed.data.points = [];
      for (const p of parsed.data.points) {
        const old = existingFor(p.id);
        if (old) { if (!matches(p, old)) throw Error('LOCATION_ID_CONFLICT'); }
        else fresh.push(p);
      }
      const newestStamp = fresh.reduce((latest, point) => Math.max(latest, point.recordedAt), 0);
      const drift = newestStamp > now ? newestStamp - now : 0;
      if (drift > CLOCK_SKEW_TOLERANCE_MS) { skewMinutes = Math.round(drift / 60000); throw Error('CLOCK_SKEW'); }
      const clockSkew = drift > CLOCK_SKEW_FLOOR_MS ? drift : 0;
      const shiftCache = new Map<string, Record<string, any> | undefined>();
      const stamped = (recordedAt: number, shift: Record<string, any>) => {
        // Historical points may have a different clock offset; future times remain approximate.
        if (!clockSkew || recordedAt <= now) return recordedAt;
        return Math.max(Number(shift.started_at), Math.min(now, recordedAt - clockSkew));
      };
      /*
       * A point that cannot belong to a shift is rejected **alone**, not with its batch.
       *
       * This used to `throw` on the first bad point, before anything was written, and the whole
       * batch — up to eighty fixes taken over a day of driving — was refused. The phone does recover:
       * it bisects on 4xx and finds the offender. But that costs up to 2n-1 round trips for n points
       * in the batch, on a connection that is already the reason the fixes were queued, so a bad
       * point at the wrong moment could lose a day of tracking. The single point is the mistake; the
       * other seventy-nine are evidence.
       *
       * What is written: every point that is inside its shift and not already stored. What is
       * reported back: how many were accepted, how many were already there, and which were refused
       * and why — so the phone can mark exactly those for review instead of retrying the batch.
       */
      refused = [];
      /*
       * A pinned provider calls the *same live phone* many times.
       *
       * A stationary engineer is not suspicious — a red light, a warehouse stop, a long visit all look
       * like a flat line, and refusing those would delete the honest part of the day. What a real
       * receiver never does is repeat a fix *exactly*, accuracy included, twenty times in a row: it
       * re-solves and the answer wobbles. A mocked provider pinned to one coordinate has no reason to
       * wobble, and that silence is the evidence. So the run is judged over the whole batch, once,
       * and only when every fix in it is identical — see `identicalRun`; the per-point refusal below
       * covers the other direction (a jump no vehicle could make).
       */
      const sameSpot = identicalRun(parsed.data.points);
      for (const p of parsed.data.points) {
        const existing = existingFor(p.id);
        if (existing) {
          if (!matches(p, existing)) throw Error('LOCATION_ID_CONFLICT');
          duplicates++; continue;
        }
        if (!shiftCache.has(p.shiftId)) shiftCache.set(p.shiftId, store.get('SELECT * FROM shifts WHERE id=? AND user_id=?', p.shiftId, res.locals.user.id));
        const shift = shiftCache.get(p.shiftId);
        const recordedAt = shift ? stamped(p.recordedAt, shift) : p.recordedAt;
        const outside = !shift || recordedAt > (shift.ended_at ?? now) + 5000 || recordedAt < cutoff
          || (recordedAt === p.recordedAt && recordedAt < Number(shift.started_at));
        if (outside) { refused.push({ id: p.id, code: 'LOCATION_OUTSIDE_SHIFT' }); continue; }
        /*
         * A fix no vehicle could have produced is refused before it is stored, and refused alone.
         *
         * The phone's own mock-location check rests on a flag the OS may not provide, so a device
         * with a spoofer installed can report anything. Until now the server took the position at its
         * word: a point 400 km away two minutes after the last one was stored, counted in the day's
         * distance, and drawn on the map beside honest ones. The check is only against the previous
         * fix of the same engineer, and only rejects what is physically impossible — see
         * `implausibleMove` — so a fast car, a tunnel and a lagging clock all still pass.
         */
        const previous = store.get('SELECT lat,lng,accuracy,recorded_at FROM locations WHERE user_id=? AND shift_id=? AND recorded_at<=? ORDER BY recorded_at DESC LIMIT 1',
          res.locals.user.id, p.shiftId, p.recordedAt);
        if (previous) {
          const move = implausibleMove({ lat: previous.lat, lng: previous.lng, accuracy: previous.accuracy, recordedAt: previous.recorded_at },
            { lat: p.lat, lng: p.lng, accuracy: p.accuracy, recordedAt });
          if (move?.code === 'IMPOSSIBLE_SPEED') { refused.push({ id: p.id, code: 'LOCATION_IMPLAUSIBLE' }); continue; }
        }
        if (sameSpot) { refused.push({ id: p.id, code: 'LOCATION_PINNED_PROVIDER' }); continue; }
        store.run(`INSERT INTO locations(point_id,user_id,shift_id,lat,lng,accuracy,speed,heading,battery,recorded_at,received_at,source)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, p.id, res.locals.user.id, p.shiftId, p.lat, p.lng, p.accuracy, p.speed, p.heading, p.battery, recordedAt, now, 'gps');
        store.run('INSERT INTO location_requests_v1(user_id,point_id,request_hash) VALUES(?,?,?)',res.locals.user.id,p.id,hash(p));
        accepted++;
        if (recordedAt < now - 5 * 60000) historicalFixes.push(recordedAt);
      }
      store.run('UPDATE users SET last_seen=? WHERE id=?', now, res.locals.user.id);
    }); } catch (error) {
      if ((error as Error).message === 'LOCATION_ID_CONFLICT') { res.status(422).json({error:'معرّف نقطة الموقع مستخدم لبيانات مختلفة أو قديمة لا يمكن تأكيدها. النقطة محفوظة على الهاتف؛ راجع المكتب.',code:'LOCATION_ID_CONFLICT'}); return; }
      if ((error as Error).message === 'CLOCK_SKEW') { res.status(422).json({error:'ساعة الهاتف متقدمة كثيرًا عن السيرفر. فعّل «الوقت التلقائي» في إعدادات الهاتف ثم أعد المحاولة.',code:'CLOCK_SKEW',skewMinutes}); return; }
      throw error;
    }
    // Recent fixes cannot belong to a completed cached day, so they only refresh the live view.
    // A delayed offline batch can change an older report: evict each affected calendar day and
    // the short-lived response cache, but do not make every second of a live track rebuild KPIs.
    for (const recordedAt of historicalFixes) invalidateDistanceDay(res.locals.user.id, recordedAt);
    if (historicalFixes.length) invalidateKpis();
    broadcast();
    // `refused` is only sent when something was refused. A phone that predates it does the old
    // arithmetic `accepted + duplicates === points.length`; on a batch with a refusal that no longer
    // holds, so such a phone distrusts the reply and bisects — correct, but slow. A phone that
    // understands `refused` accounts for it and marks exactly those rows. The mobile queue was
    // updated in the same change as this handler for that reason; do not ship one without the other.
    res.json(refused.length ? { accepted, duplicates, refused } : { accepted, duplicates });
  });
  // ---- Field visits: check in / check out around a customer with GPS proof ----
  /* ----------------------------------------------------------------------------- العملاء: قائمة الشركة
   *
   * The book belongs to the office: the manager and his sales team enter it, and they are also the
   * ones who decide which engineer serves which customer. The engineer's phone reads its own slice of
   * it and records visits against it — it cannot add to it, because a name typed in the street is how
   * one farm becomes three customers and three numbers.
   *
   * Nothing here moves a customer on its own. `users.region` matching an area is a text comparison and
   * text is not a map, so it produces a proposal sitting next to a button, and a bulk move answers
   * with a preview before it writes anything.
   */
  const CUSTOMER_SELECT = `SELECT c.*, u.name AS repName, u.color AS repColor, t.name AS priceTierName,
      (SELECT COUNT(*) FROM visits v WHERE v.customer_id=c.id) AS visitCount,
      (SELECT MAX(v.checked_in_at) FROM visits v WHERE v.customer_id=c.id) AS lastVisitAt,
      (SELECT COUNT(*) FROM visits v WHERE v.customer_id=c.id AND v.status='open') AS openVisits
    FROM customers c LEFT JOIN users u ON u.id=c.rep_id
    LEFT JOIN price_tiers t ON t.id=c.price_tier_id`;
  /** A row with no engineer is kept, not dropped: «من غير مهندس» is a state of the list, not an error. */
  const asCustomer = (row: Record<string, any> | undefined) => (row ? {
    id: row.id, repId: row.rep_id ?? null, name: row.name, phone: row.phone,
    governorate: row.governorate, district: row.district, village: row.village, notes: row.notes,
    stage: row.stage, lostReason: row.lost_reason, active: !!row.active,
    priceTierId: row.price_tier_id ?? null, priceTierName: row.priceTierName ?? '',
    createdAt: row.created_at, updatedAt: row.updated_at,
    repName: row.repName ?? 'من غير مهندس', repColor: row.repColor ?? '#94a3b8',
    visitCount: Number(row.visitCount || 0), lastVisitAt: row.lastVisitAt ?? null, openVisits: Number(row.openVisits || 0),
  } : undefined);
  const loadCustomer = (id: unknown) => store.get('SELECT * FROM customers WHERE id=?', String(id)) as Record<string, any> | undefined;
  /** A stopped type cannot be chosen for a new customer — it is a heading the office put away on purpose. */
  const loadActiveTier = (id: unknown) => store.get('SELECT id, name FROM price_tiers WHERE id=? AND active=1', String(id)) as { id: string; name: string } | undefined;
  const findActiveRep = (id: unknown) => store.get("SELECT id, name FROM users WHERE id=? AND role='rep' AND active=1", String(id)) as { id: string; name: string } | undefined;

  app.get('/api/customers', auth, (req, res) => {
    const isAdmin = res.locals.user.role === 'admin';
    const where: string[] = []; const params: any[] = [];
    // An engineer never queries his way into a colleague's list; the office sees everyone's.
    if (!isAdmin) { where.push('c.rep_id=?'); params.push(res.locals.user.id); }
    else if (typeof req.query.repId === 'string' && req.query.repId) { where.push('c.rep_id=?'); params.push(req.query.repId); }
    if (!isAdmin || req.query.includeInactive !== '1') where.push('c.active=1');
    if (isAdmin && req.query.unassigned === '1') where.push('c.rep_id IS NULL');
    for (const key of ['governorate', 'district'] as const) {
      const value = typeof req.query[key] === 'string' ? String(req.query[key]).trim() : '';
      if (isAdmin && value) { where.push(`c.${key}=?`); params.push(value); }
    }
    const stage = (CUSTOMER_STAGES as readonly string[]).includes(String(req.query.stage)) ? String(req.query.stage) : '';
    if (stage) { where.push('c.stage=?'); params.push(stage); }
    const q = typeof req.query.q === 'string' ? foldSearch(req.query.q.slice(0, 80)) : '';
    if (q) { where.push(`(instr(${searchColumn('c.name')},?)>0 OR instr(${searchColumn('c.phone')},?)>0 OR instr(${searchColumn('c.village')},?)>0 OR instr(${searchColumn('c.district')},?)>0)`); params.push(q, q, q, q); }
    const revision = String(store.get('SELECT revision FROM customers_revision_v1 WHERE id=1')!.revision);
    if (req.query.revision !== undefined && (typeof req.query.revision !== 'string' || !/^\d+$/.test(req.query.revision))) { res.status(400).json({error:'نسخة العملاء غير صحيحة.'}); return; }
    if (req.query.revision !== undefined && req.query.revision !== revision) { res.status(409).json({code:'CUSTOMERS_CHANGED',error:'تغيرت قائمة العملاء أثناء التحميل؛ أعد المحاولة.'}); return; }
    const limit = Math.min(500, Math.max(1, Math.floor(Number(req.query.limit) || 300)));
    const offset = Math.max(0, Math.min(1_000_000, Math.floor(Number(req.query.offset) || 0)));
    const rows = store.all(`${CUSTOMER_SELECT} WHERE ${where.length ? where.join(' AND ') : '1=1'}
      ORDER BY c.name COLLATE NOCASE, c.id LIMIT ? OFFSET ?`, ...params, limit + 1, offset) as Array<Record<string, any>>;
    if (String(store.get('SELECT revision FROM customers_revision_v1 WHERE id=1')!.revision) !== revision) { res.status(409).json({code:'CUSTOMERS_CHANGED',error:'تغيرت قائمة العملاء أثناء التحميل؛ أعد المحاولة.'}); return; }
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ customers: rows.slice(0, limit).map(row => asCustomer(row)!), hasMore: rows.length > limit, revision });
  });

  const customerGateError = (statusCode: number, message: string, code?: string) => Object.assign(new Error(message), { customerGate: true, statusCode, code });
  const sendCustomerGateError = (error: unknown, res: express.Response) => {
    const e = error as any;
    if (!e?.customerGate) return false;
    res.status(e.statusCode).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
    return true;
  };
  // The office adds customers for the team; a field engineer adds the customers he brings
  // himself. One route, two rules: the office assigns whoever it wants, while an engineer's new
  // customer is his by definition — a body naming a colleague is refused rather than quietly
  // reassigned, and the price list stays an office decision.
  app.post('/api/customers', auth, (req, res) => {
    const user = res.locals.user;
    const isAdmin = user.role === 'admin';
    const parsed = newCustomer.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات العميل غير صحيحة.', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) }); return;
    }
    const data = parsed.data;
    if (!isAdmin) {
      if (data.priceTierId) { res.status(403).json({ error: 'نوع السعر للمكتب هو اللي بيحدده — سجّل العميل وسيبه من غير تحديد.', code: 'PRICE_TIER_FORBIDDEN' }); return; }
      if (data.repId && data.repId !== user.id) { res.status(403).json({ error: 'العميل الجديد بيتسجّل باسمك أنت — نقله لمهندس تاني قرار المكتب.', code: 'CUSTOMER_ASSIGN_FORBIDDEN' }); return; }
      // Pipeline state belongs to the office like the price list does: his row is born «new»
      // whatever a crafted body says, and the edit screens own every later stage.
      data.stage = 'new';
      data.lostReason = '';
    }
    const name = data.name.trim(), id = randomUUID(), now = Date.now();
    let ownerName = 'الشركة';
    try {
      store.transaction(() => {
        const owner = isAdmin
          ? (data.repId ? findActiveRep(data.repId) : undefined)
          : { id: user.id, name: user.name };
        if (isAdmin && data.repId && !owner) throw customerGateError(404, 'المهندس غير موجود أو حسابه متوقف.');
        if (owner) ownerName = owner.name;
        const tier = isAdmin && data.priceTierId ? loadActiveTier(data.priceTierId) : undefined;
        if (isAdmin && data.priceTierId && !tier) throw customerGateError(404, 'نوع السعر ده مش موجود أو موقوف.', 'TIER_NOT_FOUND');
        if (!owner && store.get('SELECT id FROM customers WHERE rep_id IS NULL AND name COLLATE NOCASE=?', name))
          throw customerGateError(409, `«${name}» موجود في قائمة الشركة بالفعل — عدّل السطر الموجود بدل إضافة نسخة.`, 'CUSTOMER_EXISTS');
        if (!isAdmin) {
          // His own list first: a double tap must not leave him two rows with one name.
          if (store.get('SELECT id FROM customers WHERE rep_id=? AND name COLLATE NOCASE=?', user.id, name))
            throw customerGateError(409, `«${name}» موجود في قائمتك بالفعل — افتحه بدل ما تضيف نسخة تانية.`, 'CUSTOMER_EXISTS');
          if (store.get('SELECT id FROM customers WHERE rep_id IS NULL AND name COLLATE NOCASE=?', name))
            throw customerGateError(409, `«${name}» موجود في قائمة الشركة — اطلب من المكتب يسندّه لك.`, 'CUSTOMER_EXISTS');
        }
        store.run(`INSERT INTO customers(id,rep_id,name,phone,governorate,district,village,notes,stage,lost_reason,price_tier_id,lat,lng,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, owner?.id ?? null, name, data.phone, data.governorate, data.district, data.village,
          data.notes, data.stage, data.lostReason, tier?.id ?? null, data.lat ?? null, data.lng ?? null, now, now);
        store.audit(user.id, 'customer.create', { customerId: id, repId: owner?.id ?? null, name, priceTierId: tier?.id ?? null });
      });
    } catch (error) {
      if (sendCustomerGateError(error, res)) return;
      if (String((error as Error).message).includes('UNIQUE')) { res.status(409).json({ error: `«${name}» موجود في قائمة ${ownerName} بالفعل — عدّل السطر الموجود بدل إضافة نسخة.`, code: 'CUSTOMER_EXISTS' }); return; }
      throw error;
    }
    res.status(201).json({ customer: asCustomer(store.get(`${CUSTOMER_SELECT} WHERE c.id=?`, id)) });
  });

  app.patch('/api/customers/:id', adminOnly, (req, res) => {
    const parsed = patchCustomer.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات العميل غير صحيحة.', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) }); return; }
    const id = String(req.params.id), data = parsed.data;
    try {
      store.transaction(() => {
        // Merge with the current locked row, not an earlier snapshot from another writer.
        const current = loadCustomer(id);
        if (!current) throw customerGateError(404, 'العميل غير موجود.');
        const keep = (sent: string | undefined, value: unknown) => sent === undefined ? String(value ?? '') : sent;
        const name = String(data.name ?? current.name).trim(), stage = data.stage ?? current.stage;
        const lostReason = keep(data.lostReason, current.lost_reason);
        if (stage === 'lost' && !lostReason.trim()) throw customerGateError(400, 'اكتب سبب رفض العميل قبل ما تقفله.', 'LOST_REASON_REQUIRED');
        if (current.rep_id === null && name !== String(current.name).trim()
          && store.get('SELECT id FROM customers WHERE rep_id IS NULL AND name COLLATE NOCASE=? AND id<>?', name, id))
          throw customerGateError(409, `«${name}» موجود في قائمة الشركة بالفعل — ادمج العميلين الأول.`, 'CUSTOMER_EXISTS');
        let tierId = current.price_tier_id ?? null;
        if (data.priceTierId !== undefined) {
          if (data.priceTierId === null) tierId = null;
          else { const chosen = loadActiveTier(data.priceTierId); if (!chosen) throw customerGateError(404, 'نوع السعر ده مش موجود أو موقوف.', 'TIER_NOT_FOUND'); tierId = chosen.id; }
        }
        store.run(`UPDATE customers SET name=?, phone=?, governorate=?, district=?, village=?, notes=?, stage=?, lost_reason=?, price_tier_id=?, active=?, updated_at=? WHERE id=?`,
          name, keep(data.phone,current.phone), keep(data.governorate,current.governorate), keep(data.district,current.district),
          keep(data.village,current.village), keep(data.notes,current.notes), stage, lostReason, tierId,
          data.active === undefined ? current.active : Number(data.active), Date.now(), id);
        store.audit(res.locals.user.id, 'customer.update', { customerId: id, fields: Object.keys(data) });
      });
    } catch (error) {
      if (sendCustomerGateError(error,res)) return;
      if (String((error as Error).message).includes('UNIQUE')) { res.status(409).json({ error: 'الاسم موجود بالفعل في القائمة — ادمج العميلين الأول.', code: 'CUSTOMER_EXISTS' }); return; }
      throw error;
    }
    if ((data.active !== undefined || data.name !== undefined || data.phone !== undefined)
      && store.get('SELECT 1 FROM orders WHERE customer_id=? LIMIT 1', id)) io.to('admins').emit('order', {customerChanged:true});
    invalidateKpis(); broadcast();
    res.json({ customer: asCustomer(store.get(`${CUSTOMER_SELECT} WHERE c.id=?`, id)) });
  });

  /** Delete only while no visit, order or financial history exists. */
  app.delete('/api/customers/:id', adminOnly, (req, res) => {
    const id = String(req.params.id);
    try {
      store.transaction(() => {
        const current = loadCustomer(id);
        if (!current) throw customerGateError(404, 'العميل غير موجود.');
        const visits = Number(store.get('SELECT COUNT(*) AS c FROM visits WHERE customer_id=?', id)?.c || 0);
        if (visits) throw customerGateError(409, `العميل عليه ${visits} زيارة — وقّفه بدل الحذف عشان تاريخه يفضل مرتبط بيه.`, 'CUSTOMER_HAS_VISITS');
        const orders = Number(store.get('SELECT COUNT(*) AS c FROM orders WHERE customer_id=?', id)?.c || 0);
        if (orders) throw customerGateError(409, `العميل عليه ${orders} طلبية — وقّفه بدل الحذف عشان تاريخه يفضل مرتبط بيه.`, 'CUSTOMER_HAS_ORDERS');
        if (store.get('SELECT 1 FROM office_sales_v1 WHERE customer_id=? LIMIT 1', id)
          || store.get('SELECT 1 FROM office_debts_v1 WHERE customer_id=? LIMIT 1', id)
          || store.get('SELECT 1 FROM office_receipts_v1 WHERE customer_id=? LIMIT 1', id))
          throw customerGateError(409, 'العميل عليه سجل مبيعات أو مديونية — وقّفه بدل الحذف للحفاظ على الحساب.', 'CUSTOMER_HAS_SALES');
        store.run('DELETE FROM customers WHERE id=?', id);
        store.audit(res.locals.user.id, 'customer.delete', { name: current.name, repId: current.rep_id ?? null });
      });
    } catch (error) { if (sendCustomerGateError(error,res)) return; throw error; }
    res.json({ ok: true });
  });

  /**
   * One customer at a time — including back to the office list. Taking a customer off a man who left or
   * who travels is the same move as handing him to a new one, and the office owns both directions.
   */
  app.post('/api/customers/:id/assign', adminOnly, (req, res) => {
    const parsed = z.object({ repId: z.uuid('اختار المهندس، أو «من غير مهندس» لو العميل هيرجع قائمة الشركة.').nullable() }).strict().safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'اختار المهندس.' }); return; }
    const id = String(req.params.id);
    let unchanged = false;
    try {
      store.transaction(() => {
        const current = loadCustomer(id);
        if (!current) throw customerGateError(404, 'العميل غير موجود.');
        const from = current.rep_id ?? null;
        const owner = parsed.data.repId ? findActiveRep(parsed.data.repId) : undefined;
        if (parsed.data.repId && !owner) throw customerGateError(404, 'المهندس غير موجود أو حسابه متوقف.');
        const to = owner?.id ?? null;
        if (from === to) { unchanged = true; return; }
        const duplicate = to === null
          ? store.get('SELECT id FROM customers WHERE rep_id IS NULL AND name COLLATE NOCASE=? AND id<>?', current.name, id)
          : store.get('SELECT id FROM customers WHERE rep_id=? AND name COLLATE NOCASE=? AND id<>?', to, current.name, id);
        if (duplicate) throw customerGateError(409, to === null
          ? `«${current.name}» موجود بالفعل في قائمة الشركة — ادمج العميلين الأول.`
          : `«${current.name}» موجود عند ${owner?.name} بالفعل — ادمج العميلين قبل النقل.`, 'CUSTOMER_EXISTS');
        store.run('UPDATE customers SET rep_id=?, updated_at=? WHERE id=?', to, Date.now(), id);
        store.audit(res.locals.user.id, 'customer.assign', { customerId: id, from, to });
      });
    } catch (error) {
      if (sendCustomerGateError(error,res)) return;
      if (String((error as Error).message).includes('UNIQUE')) { res.status(409).json({ error: 'الاسم موجود بالفعل في القائمة — ادمج العميلين الأول.', code: 'CUSTOMER_EXISTS' }); return; }
      throw error;
    }
    if (!unchanged) { invalidateKpis(); broadcast(); }
    res.json({ ok: true, ...(unchanged ? { unchanged: true } : {}), customer: asCustomer(store.get(`${CUSTOMER_SELECT} WHERE c.id=?`, id)) });
  });

  /* ------------------------------------------------------------------ المناطق: مين بيشيل فين
   *
   * The same list read by place instead of by person. This is the screen that answers «كل عملاء طنطا
   * لمهندس طنطا» in one press, and the press is a review: the areas and the suggested engineer come
   * from what the office typed, and a move has to be previewed before it happens.
   */
  /** طنطا = «مركز طنطا» = «الغربية / طنطا »: spaces, the article, and the prefix word are noise. */
  const areaWord = (value: unknown) => {
    let out = String(value ?? '').trim().replace(/\s+/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه');
    // Peel «ال» twice: a doubled «الال» is a real typo in an autocomplete list, and one pass would
    // leave «الغربية» and «غربية» as two different areas of one country.
    for (let i = 0; i < 2; i += 1) out = out.replace(/^ال(?=[\p{L}]{2,})/u, '');
    return out.toLowerCase();
  };
  const areaMatch = (left: unknown, right: unknown) => {
    const a = areaWord(left); const b = areaWord(right);
    if (a.length < 2 || b.length < 2) return false;
    return a === b || a.includes(b) || b.includes(a);
  };

  app.get('/api/customers/areas', adminOnly, (_req, res) => {
    const rows = store.all(`SELECT c.governorate AS governorate, c.district AS district,
        COUNT(*) AS total,
        SUM(CASE WHEN c.rep_id IS NULL THEN 1 ELSE 0 END) AS unassigned,
        SUM(CASE WHEN c.active=0 THEN 1 ELSE 0 END) AS inactive,
        SUM(CASE WHEN EXISTS (SELECT 1 FROM visits v WHERE v.customer_id=c.id) THEN 1 ELSE 0 END) AS visited
      FROM customers c
      GROUP BY c.governorate, c.district
      ORDER BY unassigned DESC, total DESC`) as Array<Record<string, any>>;
    const ownerRows = store.all(`SELECT c.governorate AS governorate, c.district AS district, c.rep_id AS repId,
        u.name AS repName, u.active AS repActive, COUNT(*) AS customers
      FROM customers c JOIN users u ON u.id=c.rep_id
      GROUP BY c.governorate, c.district, c.rep_id`) as Array<Record<string, any>>;
    const engineers = store.all("SELECT id, name, region, color, active FROM users WHERE role='rep' AND id<>? ORDER BY active DESC, name COLLATE NOCASE", DELETED_REP_ID) as Array<Record<string, any>>;
    const sameArea = (row: Record<string, any>, area: { governorate: string; district: string }) =>
      areaWord(row.governorate) === areaWord(area.governorate)
      && areaWord(row.district) === areaWord(area.district);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      areas: rows.map(row => {
        const area = { governorate: String(row.governorate ?? ''), district: String(row.district ?? '') };
        const owners = ownerRows.filter(item => sameArea(item, area))
          .map(item => ({ repId: String(item.repId), repName: String(item.repName ?? ''), repActive: !!item.repActive, customers: Number(item.customers) }));
        const suggested = engineers.find(item => Number(item.active) && (areaMatch(item.region, area.district) || areaMatch(item.region, area.governorate)));
        return {
          governorate: area.governorate || 'من غير محافظة',
          district: area.district || 'من غير مركز',
          // The move is sent with these, not with the display labels: an area row with no district
          // typed is «district = » in the table, not «district = من غير مركز».
          bareGovernorate: area.governorate, bareDistrict: area.district,
          total: Number(row.total), unassigned: Number(row.unassigned), inactive: Number(row.inactive),
          visited: Number(row.visited),
          // One engineer holding every row here is an area that is done; split between two is the row
          // the manager actually has to look at.
          settled: owners.length > 0 && owners.every(item => item.repId === owners[0].repId),
          owners,
          suggestedRepId: suggested ? String(suggested.id) : null,
          suggestedRepName: suggested ? String(suggested.name) : '',
        };
      }),
      engineers: engineers.map(item => ({ id: String(item.id), name: String(item.name), region: String(item.region ?? ''), color: String(item.color ?? '#94a3b8'), active: !!item.active })),
      totals: {
        customers: Number(store.get('SELECT COUNT(*) AS c FROM customers')?.c || 0),
        unassigned: Number(store.get('SELECT COUNT(*) AS c FROM customers WHERE rep_id IS NULL')?.c || 0),
        areas: rows.length,
      },
    });
  });

  const assignArea = z.object({
    governorate: z.string().trim().max(80).default(''),
    district: z.string().trim().max(80).default(''),
    repId: z.uuid('اختار المهندس، أو «قائمة الشركة» لو عايز ترجّع المنطقة دي لها.').nullable(),
    // The safe half by default: hand out the ones nobody owns, and leave a colleague's customer alone
    // unless the manager said otherwise on purpose.
    onlyUnassigned: z.boolean().default(true),
    dryRun: z.boolean().default(false),
    exactArea: z.boolean().default(false),
  }).strict();

  /** Hand a whole area to an engineer — or take it back to the company's list. */
  app.post('/api/customers/assign-area', adminOnly, (req, res) => {
    const parsed = assignArea.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات المنطقة غير صحيحة.' }); return; }
    const { governorate, district, repId, onlyUnassigned, dryRun, exactArea } = parsed.data;
    if (!governorate && !district) {
      res.status(400).json({ error: 'اختار المنطقة الأول — نقل قائمة الشركة كلها مرة واحدة مش حاجة تتعمل بالغلط.', code: 'AREA_REQUIRED' });
      return;
    }
    let owner: { id: string; name: string } | undefined;
    if (repId) {
      owner = findActiveRep(repId);
      if (!owner) { res.status(404).json({ error: 'المهندس غير موجود أو حسابه متوقف.' }); return; }
    }
    // Back to the pool with «unassigned only» on is the same set on both sides of the move: it would
    // report a change that changed nothing, so the switch to flip is named instead.
    if (!repId && onlyUnassigned) {
      res.status(409).json({ error: 'ترجعهم قائمة الشركة وهم أصلًا من غير مهندس؟ اقفل «اللي من غير مهندس بس» لو عايز ترجّع عملاء مهندس.', code: 'NO_CHANGE' });
      return;
    }
    const where: string[] = []; const params: any[] = [];
    if (governorate || exactArea) { where.push('governorate=?'); params.push(governorate); }
    if (district || exactArea) { where.push('district=?'); params.push(district); }
    if (onlyUnassigned) where.push('rep_id IS NULL');
    else if (repId) { where.push('(rep_id IS NULL OR rep_id<>?)'); params.push(repId); }
    else where.push('rep_id IS NOT NULL');
    // Rows already at the destination do not count as a move or consume the cap.
    // The cap is there so a stray empty filter cannot rewrite the whole customer table in one press,
    // and the answer says when it bit.
    const AREA_LIMIT = 1000;
    const targets = store.all(`SELECT id, name, rep_id AS repId FROM customers
      WHERE ${where.join(' AND ')} ORDER BY name COLLATE NOCASE LIMIT ?`, ...params, AREA_LIMIT) as Array<{ id: string; name: string; repId: string | null }>;
    if (!targets.length) {
      res.status(409).json({ error: 'مافيش عملاء في المنطقة دي يطبّق عليهم النقل.', code: 'NO_CHANGE' });
      return;
    }
    const pool = owner
      ? store.all('SELECT id, name FROM customers WHERE rep_id=?', owner.id) as Array<{ id: string; name: string }>
      : store.all('SELECT id, name FROM customers WHERE rep_id IS NULL') as Array<{ id: string; name: string }>;
    const taken = new Map(pool.map(row => [String(row.name).trim().toLowerCase(), row.id]));
    const conflicts: Array<{ id: string; name: string }> = [];
    const moving: Array<{ id: string; name: string; fromRepId: string | null }> = [];
    const queued = new Set<string>();
    for (const row of targets) {
      const key = String(row.name).trim().toLowerCase();
      const holder = taken.get(key);
      // Either the name already belongs to that owner, or two rows in this area carry one name and only
      // one of them can land there. Either way the rest move, and the reason is in the answer.
      if ((holder !== undefined && holder !== row.id) || queued.has(key)) { conflicts.push({ id: row.id, name: row.name }); continue; }
      queued.add(key);
      moving.push({ id: row.id, name: row.name, fromRepId: row.repId ?? null });
    }
    if (!dryRun && !moving.length && conflicts.length) {
      // Everything matched but nothing can move is not a success, and it is not «nothing to do» either:
      // the fix (merge the two rows) is a different job.
      res.status(409).json({
        error: `كل عملاء المنطقة دي مرفوضين بسبب تعارض اسم عند ${owner?.name || 'قائمة الشركة'} — ادمج العميلين المتعارضين الأول.`,
        code: 'CUSTOMER_EXISTS', conflicts,
      });
      return;
    }
    if (dryRun) {
      res.json({ dryRun: true, governorate, district, repId: owner?.id ?? null, onlyUnassigned, matched: targets.length, wouldMove: moving.length, capped: targets.length === AREA_LIMIT, customers: moving, conflicts });
      return;
    }
    const now = Date.now();
    try {
      store.transaction(() => {
        if (repId && !findActiveRep(repId)) throw customerGateError(404, 'المهندس غير موجود أو حسابه متوقف.');
        for (const row of moving) {
          const current = store.get(`SELECT id,name,rep_id AS repId FROM customers WHERE ${where.join(' AND ')} AND id=?`, ...params, row.id);
          if (!current || current.name !== row.name || (current.repId ?? null) !== row.fromRepId)
            throw customerGateError(409, 'بيانات العملاء اتغيرت أثناء النقل — اعرض المنطقة وراجعها من جديد.', 'AREA_CHANGED');
          const duplicate = owner
            ? store.get('SELECT id FROM customers WHERE rep_id=? AND name COLLATE NOCASE=? AND id<>?', owner.id, row.name, row.id)
            : store.get('SELECT id FROM customers WHERE rep_id IS NULL AND name COLLATE NOCASE=? AND id<>?', row.name, row.id);
          if (duplicate) throw customerGateError(409, `«${row.name}» موجود بالفعل في القائمة المستقبلة — ادمج العميلين الأول.`, 'CUSTOMER_EXISTS');
        }
        for (const row of moving) store.run('UPDATE customers SET rep_id=?, updated_at=? WHERE id=?', owner?.id ?? null, now, row.id);
        store.audit(res.locals.user.id, 'customer.assignArea', { governorate, district, repId: owner?.id ?? null, onlyUnassigned, moved: moving.length, conflicts: conflicts.length });
      });
    } catch (error) {
      if (sendCustomerGateError(error, res)) return;
      // The index has the last word, and the move is one transaction: whatever half of it was written
      // is rolled back, and the name in the way is named instead of a stack trace.
      if (String((error as Error).message).includes('UNIQUE')) {
        res.status(409).json({ error: `«${moving[0]?.name || ''}» الاسم ده موجود عند ${owner?.name || 'قائمة الشركة'} بالفعل — ادمج العميلين الأول.`, code: 'CUSTOMER_EXISTS' });
        return;
      }
      throw error;
    }
    invalidateKpis(); broadcast();
    res.json({
      ok: true, governorate, district, repId: owner?.id ?? null, repName: owner?.name ?? '',
      matched: targets.length, moved: moving.length, skipped: conflicts.length, capped: targets.length === AREA_LIMIT,
      conflicts, customers: moving,
    });
  });

  /* ------------------------------------------------------------------ الأصناف: قائمة المكتب
   *
   * The office names the items, the pack they are sold in, and the price per buyer type. The
   * engineer's phone reads the list to build an order and never edits it — and it is not shown the
   * prices at all, because an order is items and quantities, and a number the man in the field quotes
   * from a screen becomes a promise the warehouse did not make.
   *
   * Two rules carry the rest of the design. A unit is never guessed (an item cannot be entered without
   * saying what one pack of it is), and nothing here is deleted once another record points at it:
   * stopping an item keeps every order line that named it readable.
   */
  const asProduct = (row: Record<string, any>, prices?: Array<{ tierId: string; price: number }>) => ({
    id: row.id, name: row.name, category: row.category, unit: row.unit, unitSize: row.unit_size,
    notes: row.notes, active: !!row.active, createdAt: row.created_at, updatedAt: row.updated_at,
    // Prices are added by the caller, and only for the office: an absent key is what a phone gets.
    ...(prices ? { prices } : {}),
  });

  /**
   * Every table whose schema points at `parent`, read from the schema itself.
   *
   * This is how «stop it instead of deleting it» stays true without anyone remembering to update a
   * list: the day an order line or an invoice references `products`, the guard covers it on its own, and
   * the names come from SQLite rather than from a request.
   */
  const referencingTables = (parent: string) => store.referencedBy(parent);
  /** Which records hold this row: `[{ table: 'product_prices', rows: 3 }]`. Non-empty means: do not delete. */
  const rowsHolding = (parent: string, id: string) => referencingTables(parent)
    .map(entry => ({ table: entry.table, rows: Number(store.get(`SELECT COUNT(*) AS c FROM ${entry.table} WHERE ${entry.column}=?`, id)?.c || 0) }))
    .filter(entry => entry.rows > 0);

  app.get('/api/products', auth, (req, res) => {
    const isAdmin = res.locals.user.role === 'admin';
    const where: string[] = []; const params: any[] = [];
    if (!isAdmin || req.query.includeInactive !== '1') where.push('p.active=1');
    const category = ['pesticide', 'fertilizer', 'other'].includes(String(req.query.category)) ? String(req.query.category) : '';
    if (category) { where.push('p.category=?'); params.push(category); }
    const q = typeof req.query.q === 'string' ? foldSearch(req.query.q.slice(0, 80)) : '';
    if (q) {
      const columns = ['p.name', 'p.unit', 'p.unit_size', ...(res.locals.user.role === 'admin' ? ['p.notes'] : [])];
      where.push(`(${columns.map(column => `instr(${searchColumn(column)},?)>0`).join(' OR ')})`);
      params.push(...columns.map(() => q));
    }
    // «every item that has no price for this buyer type» is the list the office still has to finish,
    // so it is a filter and not a scroll.
    const unpricedFor = typeof req.query.unpricedFor === 'string' && req.query.unpricedFor ? req.query.unpricedFor : '';
    if (isAdmin && unpricedFor) {
      where.push('p.id NOT IN (SELECT product_id FROM product_prices WHERE tier_id=?)');
      params.push(unpricedFor);
    }
    const rawLimit = req.query.limit ?? '300', rawOffset = req.query.offset ?? '0';
    if (typeof rawLimit !== 'string' || !/^\d+$/.test(rawLimit) || !Number.isSafeInteger(Number(rawLimit)) || Number(rawLimit) < 1 || Number(rawLimit) > 500
      || typeof rawOffset !== 'string' || !/^\d+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset)) || Number(rawOffset) > 1_000_000) {
      res.status(400).json({ error: 'راجع عدد الأصناف أو رقم الصفحة.' }); return;
    }
    const revision = String(store.get('SELECT revision FROM products_revision_v1 WHERE id=1')!.revision);
    if (req.query.revision !== undefined && (typeof req.query.revision !== 'string' || !/^\d+$/.test(req.query.revision))) { res.status(400).json({error:'نسخة الأصناف غير صحيحة.'}); return; }
    if (req.query.revision !== undefined && req.query.revision !== revision) { res.status(409).json({code:'PRODUCTS_CHANGED',error:'تغيرت الأصناف أثناء التحميل؛ أعد المحاولة.'}); return; }
    const limit = Number(rawLimit), offset = Number(rawOffset);
    const found = store.all(`SELECT p.* FROM products p
      WHERE ${where.length ? where.join(' AND ') : '1=1'} ORDER BY p.name COLLATE NOCASE,p.id LIMIT ? OFFSET ?`, ...params, limit + 1, offset) as Array<Record<string, any>>;
    const hasMore = found.length > limit, rows = found.slice(0, limit);
    const ids = rows.map(row => String(row.id));
    const prices = isAdmin && ids.length
      ? store.all(`SELECT pp.product_id AS productId, pp.tier_id AS tierId, pp.price AS price
          FROM product_prices pp WHERE pp.product_id IN (${ids.map(() => '?').join(',')})`, ...ids) as Array<Record<string, any>>
      : [];
    const byProduct = new Map<string, Array<{ tierId: string; price: number }>>();
    for (const price of prices) {
      const list = byProduct.get(String(price.productId)) || [];
      list.push({ tierId: String(price.tierId), price: Number(price.price) });
      byProduct.set(String(price.productId), list);
    }
    // A second process may write while this connection reads the page and its prices.
    if (String(store.get('SELECT revision FROM products_revision_v1 WHERE id=1')!.revision) !== revision) {
      res.status(409).json({code:'PRODUCTS_CHANGED',error:'تغيرت الأصناف أثناء التحميل؛ أعد المحاولة.'}); return;
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      // Prices travel to the office only. A phone that never quotes a price cannot be blamed for one.
      // What the field gets is an allow-list, not «the row minus a few keys»: the day a cost or a margin
      // column lands on `products`, it must not reach a phone just because somebody forgot to delete it.
      // `notes` is dropped on purpose too — it is the office telling itself how to store the thing, and
      // nothing on the rep's screen reads it, so nothing in his pocket should carry it.
      hasMore, offset, limit, revision,
      products: rows.map(row => {
        const shaped = asProduct(row, isAdmin ? byProduct.get(String(row.id)) ?? [] : undefined);
        return isAdmin ? shaped : { id: shaped.id, name: shaped.name, category: shaped.category, unit: shaped.unit, unitSize: shaped.unitSize, active: shaped.active };
      }),
    });
  });

  const UNIT_HINT = 'قولي الصنف ده بيتبيع إيه: عبوة / شيكارة / جركن — السعر ده للوحدة دي.';
  const productFields = z.object({
    name: z.string().trim().min(2, 'اسم الصنف مطلوب.').max(120),
    category: z.enum(['pesticide', 'fertilizer', 'other']).default('other'),
    // No default, and a required field: «كرتونة» guessed for a bottle is a price read as twelve times
    // its value, and the invoice looks finished while the number is wrong. The emptiness is checked in
    // the route rather than only by zod, because a *missing* key reports «expected string» and this is
    // the one field whose name is the whole point of the field.
    unit: z.string().trim().min(1, UNIT_HINT).max(40).optional(),
    unitSize: z.string().trim().max(60).default(''),
    notes: z.string().trim().max(500).default(''),
  });
  const priceEdits = z.array(z.object({
    tierId: z.uuid(),
    // null clears the price: «no price for this type yet» stays true rather than becoming zero, and a
    // zero price is a free item in every report that adds up later.
    price: z.number().nonnegative('السعر ما يقلش عن صفر.').max(1_000_000_000,'السعر أكبر من المسموح.').refine(value=>hasDecimalPrecision(value,2), 'السعر يقبل رقمين بعد العلامة العشرية فقط.').nullable(),
  }).strict()).max(40).default([]);
  const newProduct = productFields.extend({ prices: priceEdits }).strict();
  // Same rule as the customer book: the row keeps its category, its pack text and its notes unless the
  // call says otherwise — otherwise «وقف الصنف» would quietly reset them.
  // The same trap, the same way out: `category`, `unitSize` and `notes` all carry create-time defaults, so
  // a patch of `{ active: false }` would have reset an item's pack text and moved it under «أخرى» while
  // «وقّف الصنف» was the only thing anybody asked for.
  const patchProduct = z.object({
    name: productFields.shape.name.optional(),
    category: productFields.shape.category.unwrap().optional(),
    // An absent unit keeps the stored one; a blank one is still refused, by min(1) on the shared field.
    unit: productFields.shape.unit.optional(),
    unitSize: productFields.shape.unitSize.unwrap().optional(),
    notes: productFields.shape.notes.unwrap().optional(),
    active: z.boolean().optional(),
  }).strict();

  app.post('/api/products', adminOnly, (req, res) => {
    const parsed = newProduct.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات الصنف غير صحيحة.', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) });
      return;
    }
    const { prices, ...fields } = parsed.data;
    const tiers = store.all('SELECT id FROM price_tiers') as Array<{ id: string }>;
    const known = new Set(tiers.map(tier => String(tier.id)));
    for (const price of prices) {
      if (!known.has(price.tierId)) { res.status(404).json({ error: 'نوع السعر ده مش في القائمة.', code: 'TIER_NOT_FOUND' }); return; }
    }
    if (new Set(prices.map(price => price.tierId)).size !== prices.length) {
      res.status(400).json({ error: 'نوع سعر متكرر في الطلب — نوع واحد = سعر واحد.' }); return;
    }
    const name = fields.name.trim();
    const unit = (fields.unit ?? '').trim();
    if (!unit) { res.status(400).json({ error: UNIT_HINT, issues: [{ path: ['unit'], message: UNIT_HINT }] }); return; }
    // Same name, same pack = the same item twice, and two rows for one item is two prices for one
    // customer. A different pack is a different item and is allowed.
    if (store.get("SELECT id FROM products WHERE name COLLATE NOCASE=? AND unit COLLATE NOCASE=? AND (trim(unit_size)='' OR ?='' OR unit_size COLLATE NOCASE=?)", name, unit, fields.unitSize, fields.unitSize)) {
      res.status(409).json({ error: `«${name} — ${unit}» موجود في قائمة الأصناف بالفعل بنفس العبوة، أو حجم العبوة غير محدد.`, code: 'PRODUCT_EXISTS' }); return;
    }
    const now = Date.now();
    const id = randomUUID();
    try {
      store.transaction(() => {
        store.run(`INSERT INTO products(id,name,category,unit,unit_size,notes,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`,
          id, name, fields.category, unit, fields.unitSize, fields.notes, now, now);
        for (const price of prices) {
          if (price.price === null) continue;
          store.run('INSERT INTO product_prices(product_id,tier_id,price,updated_at) VALUES (?,?,?,?)', id, price.tierId, price.price, now);
        }
        store.audit(res.locals.user.id, 'product.create', { productId: id, name, unit, priced: prices.filter((p: { price: number | null }) => p.price !== null).length });
      });
    } catch (error) {
      if (/UNIQUE|PRODUCT_PACK_CONFLICT/.test(String((error as Error).message))) {
        res.status(409).json({ error: `«${name} — ${unit}» موجود في قائمة الأصناف بالفعل أو حجم العبوة غير محدد.`, code: 'PRODUCT_EXISTS' }); return;
      }
      throw error;
    }
    res.status(201).json({
      product: asProduct(store.get('SELECT * FROM products WHERE id=?', id)!,
        store.all('SELECT tier_id AS tierId, price FROM product_prices WHERE product_id=?', id) as Array<{ tierId: string; price: number }>),
    });
  });

  app.patch('/api/products/:id', adminOnly, (req, res) => {
    const current = store.get('SELECT * FROM products WHERE id=?', String(req.params.id)) as Record<string, any> | undefined;
    if (!current) { res.status(404).json({ error: 'الصنف غير موجود.' }); return; }
    const parsed = patchProduct.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات الصنف غير صحيحة.', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) });
      return;
    }
    // Column by column, like the customer book: `merged.unitSize` off a row that stores `unit_size` is
    // undefined, and an unrelated edit — stopping an item — would blank the pack text every price depends on.
    const keep = (sent: string | undefined, column: unknown) => (sent === undefined ? String(column ?? '') : sent);
    const name = String(parsed.data.name ?? current.name).trim();
    // An edit that sends no unit keeps the one on the row; one that sends an empty string is refused by
    // min(1) above, because «we never said what this is sold in» is not a thing a price can survive.
    const unit = keep(parsed.data.unit, current.unit).trim();
    if ((unit !== current.unit || (parsed.data.unitSize !== undefined && parsed.data.unitSize !== current.unit_size))
      && store.get('SELECT 1 AS x FROM warehouse_stock WHERE product_id=? LIMIT 1', current.id)) {
      res.status(409).json({ error: 'الصنف له رصيد مسجّل؛ تغيير الوحدة أو العبوة يغيّر معنى الرصيد. أضف صنفًا جديدًا بدلًا من ذلك.' }); return;
    }
    if (!unit) { res.status(400).json({ error: UNIT_HINT, issues: [{ path: ['unit'], message: UNIT_HINT }] }); return; }
    // Renaming into another item's slot is the same duplicate, so it is refused the same way — and the
    // message says which one is in the way.
    const size = keep(parsed.data.unitSize, current.unit_size);
    const clash = store.get("SELECT id, name FROM products WHERE name COLLATE NOCASE=? AND unit COLLATE NOCASE=? AND (trim(unit_size)='' OR ?='' OR unit_size COLLATE NOCASE=?) AND id<>?", name, unit, size, size, current.id) as { id: string; name: string } | undefined;
    if (clash) {
      res.status(409).json({ error: `«${name} — ${unit}» هو «${clash.name}» الموجود بالفعل. عدّل السطر اللي موجود بدل ما تعمل صنفين.`, code: 'PRODUCT_EXISTS' });
      return;
    }
    try { store.transaction(() => {
      // Merge against the locked row, not the earlier snapshot: unrelated concurrent edits must
      // survive, and an opening balance can appear between the preflight check and this lock.
      const locked = store.get('SELECT * FROM products WHERE id=?', current.id);
      if (!locked) throw new Error('PRODUCT_MISSING');
      const lockedUnit = keep(parsed.data.unit, locked.unit).trim();
      const lockedSize = keep(parsed.data.unitSize, locked.unit_size);
      if ((lockedUnit !== locked.unit || lockedSize !== locked.unit_size) && store.get('SELECT 1 FROM warehouse_stock WHERE product_id=? LIMIT 1', current.id)) throw new Error('PRODUCT_HAS_STOCK');
      store.run(`UPDATE products SET name=?, category=?, unit=?, unit_size=?, notes=?, active=?, updated_at=? WHERE id=?`,
        parsed.data.name ?? locked.name, parsed.data.category ?? locked.category, lockedUnit, lockedSize,
        keep(parsed.data.notes, locked.notes), parsed.data.active === undefined ? locked.active : (parsed.data.active ? 1 : 0), Date.now(), current.id);
      store.audit(res.locals.user.id, 'product.update', { productId: current.id, fields: Object.keys(parsed.data) });
    }); } catch(e) {
      if ((e as Error).message === 'PRODUCT_MISSING') {res.status(404).json({error:'الصنف غير موجود.'});return;}
      if ((e as Error).message === 'PRODUCT_HAS_STOCK') {res.status(409).json({error:'الصنف له رصيد مسجّل؛ تغيير الوحدة أو العبوة يغيّر معنى الرصيد. أضف صنفًا جديدًا بدلًا من ذلك.'});return;}
      if (/PRODUCT_PACK_CONFLICT|UNIQUE/.test(String(e))) {res.status(409).json({error:'الصنف بنفس الوحدة والعبوة موجود، أو حجم العبوة غير محدد؛ راجع الصنف الموجود.',code:'PRODUCT_EXISTS'});return;} throw e;
    }
    res.json({
      product: asProduct(store.get('SELECT * FROM products WHERE id=?', current.id)!,
        store.all('SELECT tier_id AS tierId, price FROM product_prices WHERE product_id=?', current.id) as Array<{ tierId: string; price: number }>),
    });
  });

  /**
   * Every price of one item, in one call — that is how a price list actually gets edited: the whole
   * row is written at once, so «جملة اتزودت ونصف جملة لأ» cannot arrive as two half-finished requests.
   */
  app.put('/api/products/:id/prices', adminOnly, (req, res) => {
    const current = store.get('SELECT * FROM products WHERE id=?', String(req.params.id)) as Record<string, any> | undefined;
    if (!current) { res.status(404).json({ error: 'الصنف غير موجود.' }); return; }
    const parsed = z.object({ prices: priceEdits }).strict().safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'الأسعار غير صحيحة.' }); return; }
    const { prices } = parsed.data;
    const known = new Set((store.all('SELECT id FROM price_tiers') as Array<{ id: string }>).map(tier => String(tier.id)));
    const missing = prices.filter(price => !known.has(price.tierId)).map(price => price.tierId);
    if (missing.length) { res.status(404).json({ error: 'في نوع سعر مش موجود في القائمة.', code: 'TIER_NOT_FOUND', missing }); return; }
    if (new Set(prices.map(price => price.tierId)).size !== prices.length) {
      res.status(400).json({ error: 'نوع سعر متكرر في الطلب — نوع واحد = سعر واحد.' }); return;
    }
    const now = Date.now();
    // Types not mentioned in the call are left alone: the screen that edits «جملة» only must not wipe the
    // rest of the row by omission.
    store.transaction(() => {
      for (const price of prices) {
        if (price.price === null) store.run('DELETE FROM product_prices WHERE product_id=? AND tier_id=?', current.id, price.tierId);
        else store.run(`INSERT INTO product_prices(product_id,tier_id,price,updated_at) VALUES (?,?,?,?)
          ON CONFLICT(product_id,tier_id) DO UPDATE SET price=excluded.price, updated_at=excluded.updated_at`,
        current.id, price.tierId, price.price, now);
      }
      store.audit(res.locals.user.id, 'product.prices', {
        productId: current.id,
        set: prices.filter(price => price.price !== null).map(price => ({ tierId: price.tierId, price: price.price })),
        cleared: prices.filter(price => price.price === null).map(price => price.tierId),
      });
    });
    res.json({
      product: asProduct(current,
        store.all('SELECT tier_id AS tierId, price FROM product_prices WHERE product_id=?', current.id) as Array<{ tierId: string; price: number }>),
    });
  });

  /** Deleting is only possible while nothing points at the item; otherwise it is stopped. */
  app.delete('/api/products/:id', adminOnly, (req, res) => {
    if (store.get('SELECT 1 AS x FROM inventory_movements WHERE product_id=? LIMIT 1', String(req.params.id)) || store.get('SELECT 1 AS x FROM warehouse_stock WHERE product_id=? LIMIT 1', String(req.params.id))) { res.status(409).json({ error: 'الصنف له سجل مخزون — وقّفه بدل الحذف للحفاظ على الحركات.', code: 'PRODUCT_HAS_STOCK' }); return; }
    const current = store.get('SELECT * FROM products WHERE id=?', String(req.params.id)) as Record<string, any> | undefined;
    if (!current) { res.status(404).json({ error: 'الصنف غير موجود.' }); return; }
    const holders = rowsHolding('products', current.id).filter(entry => entry.table !== 'product_prices');
    if (holders.length) {
      const summary = holders.map(entry => `${entry.rows} سطر في ${entry.table}`).join('، ');
      res.status(409).json({ error: `الصنف ده مستخدم: ${summary}. وقّفه بدل الحذف عشان السجلات اللي اسمه فيها تفضل مقروءة.`, code: 'PRODUCT_IN_USE' });
      return;
    }
    store.run('DELETE FROM products WHERE id=?', current.id);
    store.audit(res.locals.user.id, 'product.delete', { name: current.name, unit: current.unit });
    // Its own prices go with it — a price for an item nobody sells is noise, which is the opposite of
    // the customer case above, where the history is the point.
    res.json({ ok: true });
  });

  /* -------------------------------------------------------- أنواع المشترى: راس قائمة الأسعار
   *
   * The office names these; the columns of the price list are exactly this list. Deleting a type that
   * still holds prices is refused, because cascade would take twenty prices with it to remove one
   * heading — stopping it keeps the numbers for the day the type comes back.
   */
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

  // «أنواع الأسعار» and the two refusals that keep the order form usable.
  mountPriceTiers(app, { store, adminOnly, gateError: customerGateError, sendGateError: sendCustomerGateError });

  app.post('/api/visits/check-in', repOnly, (req, res) => {
    const parsed = newVisit.safeParse(req.body);
    if (!parsed.success) {
      const hasLoc = req.body && typeof req.body.location === 'object' && req.body.location !== null && typeof req.body.location.lat === 'number';
      const gpsIssue = parsed.error.issues.some(issue => issue.path[0] === 'location');
      if (!hasLoc || gpsIssue) {
        res.status(422).json({
          error: hasLoc ? 'إشارة GPS غير صالحة أو دقتها أضعف من ١٢٠ مترًا. انتظر حتى تثبت الإشارة.' : 'GPS مطلوب — فعّل الموقع قبل تسجيل الزيارة.',
          code: 'GPS_REQUIRED', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })),
        }); return;
      }
      // The name is no longer something the phone types, so the message that used to ask for it has to
      // say what is actually missing — otherwise an older build reading this text fixes the wrong field.
      res.status(400).json({ error: 'اختار العميل من قائمتك الأول — الزيارة ما تتسجلش على اسم مكتوب بإيدك.', code: 'CUSTOMER_REQUIRED', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) }); return;
    }
    if (req.body && typeof req.body.deviceId === 'string' && req.body.deviceId.trim().length >= 3) {
      const de = bindDevice(res.locals.user, String(req.body.deviceId).trim());
      if (de) { res.status(403).json({ error: de, code: 'DEVICE_MISMATCH' }); return; }
    }
    const data = parsed.data;
    const matchesCheckIn = (visit: Record<string, any>) => visit.userId === res.locals.user.id && visit.customerId === data.customerId
      && visit.purpose === data.purpose && visit.inLat === data.location.lat && visit.inLng === data.location.lng && visit.inAccuracy === (data.location.accuracy ?? null);
    const existing = visitRow(data.id);
    if (existing) {
      if (!matchesCheckIn(existing)) { res.status(409).json({ error: 'معرّف الزيارة مستخدم لبيانات مختلفة؛ راجع الزيارة المحفوظة.', code: 'VISIT_ID_IN_USE' }); return; }
      res.status(200).json({ visit: existing, duplicate: true }); return;
    }
    // A queued check-in from an old phone may have dependent visits and orders; retain that
    // historical visit label rather than silently losing it. It is never an office receipt.
    if (data.purpose === 'collection' && data.recordedAt === undefined) {
      res.status(403).json({ error: 'التحصيل لفريق المبيعات فقط. اختار غرض زيارة آخر وحدّث التطبيق.', code: 'FIELD_COLLECTION_DISABLED' }); return;
    }
    /*
     * A visit typed in a field with no signal is sent later by the phone's outbox, naming the
     * moment it was actually recorded. The server cannot see that moment, so the only thing it
     * can check is that the time falls inside one of this engineer's own shifts and inside the
     * window a phone may hold a visit. The row is marked `recordedOffline` so the manager can
     * tell a live record from a replayed one.
     */
    const now = Date.now();
    let checkedInAt = now;
    let offline = false;
    if (data.recordedAt !== undefined) {
      const at = Number(data.recordedAt);
      const insideShift = store.get('SELECT id FROM shifts WHERE user_id=? AND started_at<=? AND (ended_at IS NULL OR ended_at>=?) ORDER BY started_at DESC,id DESC LIMIT 1',
        res.locals.user.id, at, at);
      const reason = at > now + 60000 ? 'الوقت المرسل في المستقبل.'
        : at < now - OFFLINE_WINDOW_MS ? 'الزيارة أقدم من ٧ أيام، مش ممكن تتسجل بأثر رجعي.'
        : !insideShift ? 'مفيش وردية مسجلة في الوقت ده.'
        : '';
      if (reason) { res.status(422).json({ error: `الزيارة المتأخرة مرفوضة: ${reason}`, code: 'OFFLINE_VISIT_REJECTED' }); return; }
      checkedInAt = at;
      offline = true;
    } else {
      const shift = store.get('SELECT id FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', res.locals.user.id);
      if (!shift) { res.status(409).json({ error: 'ابدأ الوردية أولًا قبل تسجيل الزيارة.' }); return; }
    }
    const open = store.get('SELECT id, checked_in_at AS checkedInAt FROM visits WHERE user_id=? AND status=?', res.locals.user.id, 'open');
    if (open && !offline) {
      // Saying "لديك زيارة مفتوحة" while the visit is not on this screen is how an engineer
      // gets stuck: name the day so he knows where to look (it is listed under "الزيارات").
      const fromEarlier = localDate(config.timezone, Number(open.checkedInAt)) !== localDate(config.timezone);
      res.status(409).json({
        error: fromEarlier
          ? 'لديك زيارة مفتوحة من يوم سابق — افتح تبويب «الزيارات»، ستجدها بالأعلى، واقفلها الأول.'
          : 'لديك زيارة مفتوحة. أنهِها قبل بدء زيارة جديدة.',
        openVisitId: open.id,
      });
      return;
    }
    /*
     * A replayed visit arriving while another visit is open, or after its own shift ended, is
     * stored closed with the automatic marker and no invented departure time. The engineer can
     * provide the missing result; refusing it would discard a visit that really happened.
     */
    // The book is the only source of a customer's name: the visit is written with the name the office
    // typed, so «محمود» on a phone and «مزرعة محمود» in the dashboard cannot become two ledgers for one
    // farm. A replay of a visit that is already stored short-circuited above, so a queued visit is
    // never refused because the office moved its customer in the meantime.
    const customer = store.get('SELECT id, name, phone, governorate, district, village, active, rep_id AS repId FROM customers WHERE id=?', data.customerId) as Record<string, any> | undefined;
    if (!customer) {
      res.status(400).json({ error: 'العميل ده مش في قائمة الشركة. اختار واحد موجود، أو اطلب من المكتب يضيفه.', code: 'CUSTOMER_NOT_FOUND' });
      return;
    }
    if (customer.repId !== res.locals.user.id) {
      // The engineer does not choose who he serves, and the phone is not asked to enforce that — the
      // list it was given is already his, and this is where a hand-crafted request stops.
      res.status(403).json({ error: 'العميل ده مش من قائمتك — المكتب هو اللي بيحدد مين يخدم كل عميل.', code: 'CUSTOMER_NOT_YOURS' });
      return;
    }
    if (!customer.active) {
      res.status(409).json({ error: 'العميل متوقف. لو لازم يتزار، خلّي المكتب يرجّعه من شاشة العملاء.', code: 'CUSTOMER_INACTIVE' });
      return;
    }

    let replay = false;
    try { store.transaction(() => {
      // Every state-dependent check must be repeated after the write lock, because another
      // server can create a visit, stop the shift or reassign the customer in the meantime.
      const saved = visitRow(data.id);
      if (saved) {
        if (!matchesCheckIn(saved)) throw Object.assign(new Error('معرّف الزيارة مستخدم لبيانات مختلفة؛ راجع الزيارة المحفوظة.'), { statusCode: 409, code: 'VISIT_ID_IN_USE', visitGate: true });
        replay = true; return;
      }
      const shift = offline
        ? store.get('SELECT id,ended_at FROM shifts WHERE user_id=? AND started_at<=? AND (ended_at IS NULL OR ended_at>=?) ORDER BY started_at DESC,id DESC LIMIT 1', res.locals.user.id, checkedInAt, checkedInAt)
        : store.get('SELECT id,ended_at FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC,id DESC LIMIT 1', res.locals.user.id);
      if (!shift) throw Object.assign(new Error(offline ? 'الزيارة المتأخرة مرفوضة: مفيش وردية مسجلة في الوقت ده.' : 'ابدأ الوردية أولًا قبل تسجيل الزيارة.'), { statusCode: offline ? 422 : 409, code: offline ? 'OFFLINE_VISIT_REJECTED' : undefined, visitGate: true });
      const lockedOpen = store.get("SELECT id FROM visits WHERE user_id=? AND status='open'", res.locals.user.id);
      if (lockedOpen && !offline) throw Object.assign(new Error('لديك زيارة مفتوحة. أنهِها قبل بدء زيارة جديدة.'), { statusCode: 409, openVisitId: lockedOpen.id, visitGate: true });
      const lockedCustomer = store.get('SELECT id,name,phone,governorate,district,village,active,rep_id AS repId,lat,lng FROM customers WHERE id=?', data.customerId);
      if (!lockedCustomer) throw Object.assign(new Error('العميل ده مش في قائمة الشركة.'), { statusCode: 400, code: 'CUSTOMER_NOT_FOUND', visitGate: true });
      if (lockedCustomer.repId !== res.locals.user.id) throw Object.assign(new Error('العميل ده مش من قائمتك — المكتب هو اللي بيحدد مين يخدم كل عميل.'), { statusCode: 403, code: 'CUSTOMER_NOT_YOURS', visitGate: true });
      if (!lockedCustomer.active) throw Object.assign(new Error('العميل متوقف. لو لازم يتزار، خلّي المكتب يرجّعه من شاشة العملاء.'), { statusCode: 409, code: 'CUSTOMER_INACTIVE', visitGate: true });
      // A historical visit cannot still be open if its own shift has ended, even when the
      // engineer already started a different shift. Preserve it as awaiting its real result.
      const closedOnArrival = Boolean(lockedOpen) || (offline && shift.ended_at !== null);
      store.run(`INSERT INTO visits(id,user_id,customer_name,customer_id,governorate,district,village,phone,purpose,notes,status,checked_in_at,checked_out_at,duration_seconds,auto_closed,recorded_offline,outcome,in_lat,in_lng,in_accuracy,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, data.id, res.locals.user.id, String(lockedCustomer.name), lockedCustomer.id,
        data.governorate || String(lockedCustomer.governorate || ''), data.district || String(lockedCustomer.district || ''),
        data.village || String(lockedCustomer.village || ''), data.phone || String(lockedCustomer.phone || ''), data.purpose, data.notes,
        closedOnArrival ? 'closed' : 'open', checkedInAt, null,
        null, closedOnArrival ? 1 : 0, offline ? 1 : 0,
        closedOnArrival ? AUTO_CLOSED_OUTCOME : '', data.location.lat, data.location.lng, data.location.accuracy ?? null, now);
      /*
       * How far the arrival was from the customer, recorded and not enforced.
       *
       * A visit kept only the engineer's position, so nothing could compare it with where the
       * customer actually is — the office read «وصل الساعة ١٠:٤٢» with no way to tell a farm gate from
       * a café across town. Now that the customer book can hold a coordinate, the distance is
       * computed at check-in and stored beside the fix.
       *
       * It is a number on the visit, not a refusal. A customer's building, a mall and a market stall
       * all have the same coordinate and different doors; a 500 m radius would refuse honest visits
       * and teach engineers to fake them. The office can open the visit and see for itself.
       */
      if (lockedCustomer.lat != null && lockedCustomer.lng != null) {
        store.run('UPDATE visits SET arrival_distance_m=? WHERE id=?',
          Math.round(haversine({ lat: Number(lockedCustomer.lat), lng: Number(lockedCustomer.lng) }, data.location)), data.id);
      }
      store.audit(res.locals.user.id, offline ? 'visit.check_in_offline' : 'visit.check_in',
        { visitId: data.id, purpose: data.purpose, customerId: lockedCustomer.id, ...(offline ? { recordedAt: checkedInAt } : {}) });
    }); } catch (error) {
      if ((error as any)?.visitGate) { const e = error as any; res.status(e.statusCode).json({ error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.openVisitId ? { openVisitId: e.openVisitId } : {}) }); return; }
      throw error;
    }
    if (replay) { res.status(200).json({ visit: visitRow(data.id), duplicate: true }); return; }
    io.to('admins').emit('visit', visitRow(data.id));
    invalidateKpis(); broadcast();
    res.status(201).json({ visit: visitRow(data.id), duplicate: false, ...(offline ? { recordedOffline: true } : {}) });
  });
  app.post('/api/visits/:id/check-out', repOnly, (req, res) => {
    const parsed = closeVisit.safeParse(req.body ?? {});
    // The first broken rule is the useful sentence ("اكتب نتيجة الزيارة…"), not the generic one.
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات إنهاء الزيارة غير صحيحة.', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) }); return; }
    const visit = visitRow(String(req.params.id));
    if (!visit || visit.userId !== res.locals.user.id) { res.status(404).json({ error: 'الزيارة غير موجودة.' }); return; }
    const original = () => store.get('SELECT * FROM visit_checkout_requests_v1 WHERE visit_id=?', visit.id);
    const sameRequest = (saved: Record<string, any>) => {
      const previous = original(), data = parsed.data;
      if (data.requestId) return !!previous && previous.request_id === data.requestId && previous.captured_at === data.requestCapturedAt;
      if (data.recordedAt !== undefined) return previous?.recorded_at != null
        ? previous.recorded_at === data.recordedAt : Number(saved.checkedOutAt) === data.recordedAt;
      return true; // Legacy live clients have no request time or identity to compare.
    };
    const saveRequest = () => store.run('INSERT OR REPLACE INTO visit_checkout_requests_v1(visit_id,request_id,captured_at,recorded_at) VALUES(?,?,?,?)',
      visit.id, parsed.data.requestId ?? null, parsed.data.requestCapturedAt ?? null, parsed.data.recordedAt ?? null);
    const confirmation = () => ({ ...(parsed.data.requestId ? { checkoutRequestId: parsed.data.requestId, checkoutCapturedAt: parsed.data.requestCapturedAt } : {}), ...(parsed.data.recordedAt !== undefined ? { checkoutRecordedAt: parsed.data.recordedAt } : {}) });
    const sameResult = (saved: Record<string, any> | undefined) => !!saved && sameRequest(saved) && saved.status === 'closed'
      && !(saved.autoClosed && saved.outcome === AUTO_CLOSED_OUTCOME) && saved.outcome === parsed.data.outcome
      && (!parsed.data.notes || saved.notes === parsed.data.notes)
      && saved.outLat === (parsed.data.location?.lat ?? null) && saved.outLng === (parsed.data.location?.lng ?? null);
    if (parsed.data.amount !== null && parsed.data.amount > 0) {
      // Only acknowledge a replay of a previously saved legacy amount. Never treat a new
      // field amount as a customer receipt or discard it while claiming a successful save.
      const old = store.get("SELECT amount FROM reports WHERE id=? AND user_id=? AND type='collection'", `visit:${visit.id}`, res.locals.user.id);
      const completed = visit.status === 'closed' && !(Number(visit.autoClosed) === 1 && visit.outcome === AUTO_CLOSED_OUTCOME);
      if (!completed || !old || Number(old.amount) !== parsed.data.amount || visit.outcome !== parsed.data.outcome) {
        res.status(403).json({ error: 'التحصيل لفريق المبيعات فقط. المبلغ لم يُسجّل ولم يُخصم من حساب العميل؛ راجع المكتب. حدّث التطبيق لتسجيل نتيجة الزيارة بدون مبلغ.', code: 'FIELD_COLLECTION_DISABLED' }); return;
      }
    }
    const now = Date.now();
    if (visit.status === 'closed') {
      /*
       * A visit the system closed because the shift ended (or the app was killed) never got its
       * result. The row is closed, so the normal path answered "duplicate" and the engineer had
       * no way to say what happened — the one field the audit trail exists for. Writing the
       * result now is allowed; the duration stays unknown, so `auto_closed` stays set and the
       * KPI average keeps ignoring it.
       */
      // Only while the result is still the automatic text: once it is written it is not
      // rewritten by a retry (the queued request may arrive twice), exactly like a normal visit.
      if (Number(visit.autoClosed) !== 1 || visit.outcome !== AUTO_CLOSED_OUTCOME) {
        // Do not acknowledge a different result as if it had been saved; that can make an
        // offline phone delete a queued result that never reached the register.
        if (!sameResult(visit)) {
          res.status(409).json({ error: 'الزيارة انتهت بنتيجة مختلفة؛ راجع المكتب قبل إعادة المحاولة.', code: 'VISIT_RESULT_CONFLICT' }); return;
        }
        res.json({ visit, duplicate: true, ...confirmation() });
        return;
      }
      const late = parsed.data;
      // A visit replayed from the outbox knows both ends: the check-in it was queued with and the
      // moment the phone closed it. Apply the same time window as a normal offline check-out;
      // silently clamping a future or stale `recordedAt` made the export claim the wrong time.
      let lateAt: number | null = null;
      if (late.recordedAt !== undefined) {
        const at = Number(late.recordedAt);
        const reason = at > now + 60000 ? 'الوقت المرسل في المستقبل.'
          : at < now - OFFLINE_WINDOW_MS ? 'الإنهاء أقدم من ٧ أيام، مش ممكن يتسجل بأثر رجعي.'
          : at < Number(visit.checkedInAt) - 60000 ? 'وقت الإنهاء قبل وقت الزيارة.'
          : '';
        if (reason) { res.status(422).json({ error: `الإنهاء المتأخر مرفوض: ${reason}`, code: 'OFFLINE_VISIT_REJECTED' }); return; }
        lateAt = Math.max(Number(visit.checkedInAt), at);
      }
      const lateDuration = lateAt === null ? null : Math.max(0, Math.round((lateAt - Number(visit.checkedInAt)) / 1000));
      // The result and audit commit together, only if the automatic placeholder is still there.
      let changed = false;
      store.transaction(() => {
        changed = Number(store.run("UPDATE visits SET outcome=?, notes=?, out_lat=?, out_lng=? WHERE id=? AND status='closed' AND auto_closed=1 AND outcome=?",
          late.outcome, late.notes || visit.notes, late.location?.lat ?? null, late.location?.lng ?? null, visit.id, AUTO_CLOSED_OUTCOME).changes) > 0;
        if (!changed) return;
        saveRequest();
        if (lateAt !== null) {
          store.run('UPDATE visits SET checked_out_at=?, duration_seconds=?, recorded_offline=1 WHERE id=?', lateAt, lateDuration, visit.id);
        }
        store.audit(res.locals.user.id, 'visit.result_recorded_late', { visitId: visit.id });
      });
      if (!changed) {
        const saved = visitRow(visit.id);
        if (sameResult(saved)) { res.json({ visit: saved, duplicate: true, ...confirmation() }); return; }
        res.status(409).json({ error: 'حالة الزيارة اتغيرت أثناء الحفظ؛ راجعها وأعد المحاولة.', code: 'VISIT_CHANGED' }); return;
      }
      io.to('admins').emit('visit', visitRow(visit.id));
      invalidateKpis(); broadcast();
      res.json({ visit: visitRow(visit.id), duplicate: false, recordedLate: true, ...confirmation() });
      return;
    }
    const data = parsed.data;
    /*
     * The outbox sends the instant the visit was closed on the phone. It has to be inside the
     * visit itself, inside the window a phone may hold, and never in the future — otherwise the
     * duration would be negative or invented, and a negative duration is worse than none.
     */
    let closedAt = now;
    let offline = false;
    if (data.recordedAt !== undefined) {
      const at = Number(data.recordedAt);
      const reason = at > now + 60000 ? 'الوقت المرسل في المستقبل.'
        : at < now - OFFLINE_WINDOW_MS ? 'الإنهاء أقدم من ٧ أيام، مش ممكن يتسجل بأثر رجعي.'
        : at < Number(visit.checkedInAt) - 60000 ? 'وقت الإنهاء قبل وقت الزيارة.'
        : '';
      if (reason) { res.status(422).json({ error: `الإنهاء المتأخر مرفوض: ${reason}`, code: 'OFFLINE_VISIT_REJECTED' }); return; }
      closedAt = Math.max(Number(visit.checkedInAt), at);
      offline = true;
    }
    const duration = Math.max(0, Math.round((closedAt - Number(visit.checkedInAt)) / 1000));
    // Closing a visit and its audit entry are one operation. Do not overwrite a result or
    // automatic closure that occurred while this request waited for the lock.
    let changed = false;
    store.transaction(() => {
      changed = Number(store.run(`UPDATE visits SET status='closed', checked_out_at=?, duration_seconds=?, outcome=?, notes=?,
        out_lat=?, out_lng=?, recorded_offline=MAX(recorded_offline, ?) WHERE id=? AND status='open'`, closedAt, duration, data.outcome, data.notes || visit.notes,
        data.location?.lat ?? null, data.location?.lng ?? null, offline ? 1 : 0, visit.id).changes) > 0;
      if (!changed) return;
      saveRequest();
      store.audit(res.locals.user.id, offline ? 'visit.check_out_offline' : 'visit.check_out',
        { visitId: visit.id, durationSeconds: duration, ...(offline ? { recordedAt: closedAt } : {}) });
    });
    if (!changed) {
      const saved = visitRow(visit.id);
      if (sameResult(saved)) { res.json({ visit: saved, duplicate: true, ...confirmation() }); return; }
      res.status(409).json({ error: 'حالة الزيارة اتغيرت أثناء الحفظ؛ راجعها وأعد المحاولة.', code: 'VISIT_CHANGED' }); return;
    }
    io.to('admins').emit('visit', visitRow(visit.id));
    invalidateKpis(); broadcast();
    res.json({ visit: visitRow(visit.id), duplicate: false, ...confirmation() });
  });
  /* The field sends quantities only. Prices belong to a sales invoice, never to the recommendation. */
  const ORDER_SELECT = `SELECT o.id, o.customer_id AS customerId, o.visit_id AS visitId, o.user_id AS userId,
      c.name AS customerName, c.phone AS customerPhone, c.active AS customerActive, c.price_tier_id AS customerTierId, t.name AS customerTierName,
      COALESCE(u.name,o.rep_name_snapshot) AS repName, COALESCE(u.color,'#28745b') AS repColor,
      o.status, o.notes, o.recommendation, o.total, o.recorded_offline AS recordedOffline,
      EXISTS(SELECT 1 FROM office_sales_v1 s WHERE s.order_id=o.id) AS sold,
      EXISTS(SELECT 1 FROM cancelled_orders_v1 x WHERE x.order_id=o.id) AS cancelled,
      (SELECT x.reason FROM cancelled_orders_v1 x WHERE x.order_id=o.id) AS cancelReason,
      (SELECT x.created_at FROM cancelled_orders_v1 x WHERE x.order_id=o.id) AS cancelledAt,
      o.created_at AS createdAt, o.updated_at AS updatedAt, o.sent_at AS sentAt,
      o.priced_at AS pricedAt, pb.name AS pricedByName
    FROM orders o
    JOIN customers c ON c.id=o.customer_id
    LEFT JOIN price_tiers t ON t.id=c.price_tier_id
    LEFT JOIN users u ON u.id=o.user_id
    LEFT JOIN users pb ON pb.id=o.priced_by`;
  function orderLineRows(orderId: string, withPrices: boolean) {
    return store.all(`SELECT id, position, product_id AS productId, product_name AS productName,
        unit, unit_size AS unitSize, qty, notes${withPrices ? ', tier_id AS tierId, price' : ''}
      FROM order_lines WHERE order_id=? ORDER BY position`, orderId) as Array<Record<string, any>>;
  }
  function orderRow(id: string, audience: 'rep' | 'office') {
    const row = store.get(`${ORDER_SELECT} WHERE o.id=?`, id) as Record<string, any> | undefined;
    if (!row) return undefined;
    const withPrices = audience === 'office';
    const shaped: Record<string, any> = {
      id: row.id, customerId: row.customerId, visitId: row.visitId ?? null, status: row.status, sold:Boolean(row.sold),
      cancelled:Boolean(row.cancelled), cancelReason: row.cancelReason ?? '', cancelledAt: row.cancelledAt ?? null, notes: row.notes,
      recommendation: row.recommendation,
      customerName: row.customerName, recordedOffline: Boolean(row.recordedOffline),
      createdAt: row.createdAt, sentAt: row.sentAt ?? null,
      lines: orderLineRows(id, false),
    };
    if (withPrices) {
      shaped.customerPhone = row.customerPhone;
      shaped.customerActive = Boolean(row.customerActive);
      shaped.customerTierId = row.customerTierId ?? null;
      shaped.customerTierName = row.customerTierName ?? '';
      shaped.repName = row.repName; shaped.repColor = row.repColor;
    }
    return shaped;
  }
  /**
   * Resolve every line against the catalogue and freeze what the office will read: a line is stored
   * with the name and the pack as they were that day, so renaming «شيكارة» to «جوال» next month does
   * not rewrite a promise the yard already heard. Returns the reason in words — the phone shows this
   * sentence verbatim, and it is the difference between «حدّث القائمة» and a stack trace.
   */
  function resolveOrderLines(lines: Array<{ productId: string; qty: number; notes: string }>) {
    const ids = lines.map(line => line.productId);
    if (new Set(ids).size !== ids.length) return { error: 'في صنف متكرر في الطلبية — زوّد عدده بدل ما تضيف سطر تاني.' } as const;
    const rows = store.all(`SELECT id, name, unit, unit_size AS unitSize, active FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids) as Array<Record<string, any>>;
    const byId = new Map(rows.map(row => [String(row.id), row]));
    if (ids.some(id => !byId.get(id))) return { error: 'في صنف مش موجود في قائمة الأصناف — حدّث القائمة من التطبيق وابعث تاني.' } as const;
    const stopped = ids.filter(id => !byId.get(id)!.active);
    if (stopped.length) {
      const names = stopped.map(id => `«${byId.get(id)!.name}»`).join('، ');
      return { error: `${names} موقوف من القائمة — ما يتسجلش في طلبية جديدة. لو لازم يترجعلها سطر، المكتب يفكّ إيقافه.` } as const;
    }
    return {
      resolved: lines.map(line => {
        const product = byId.get(line.productId)!;
        return {
          productId: String(product.id), name: String(product.name), unit: String(product.unit),
          unitSize: String(product.unitSize ?? ''), qty: line.qty, notes: line.notes,
        };
      }),
    } as const;
  }
  /** The customer gate a visit already obeys — an order is booked the same way and refuses the same three ways. */
  function orderCustomerGate(repId: string, customerId: string) {
    const customer = store.get('SELECT id, name, active, rep_id AS repId FROM customers WHERE id=?', customerId) as Record<string, any> | undefined;
    if (!customer) return { error: 'العميل ده مش في قائمة الشركة. اختار واحد موجود، أو اطلب من المكتب يضيفه.', code: 'CUSTOMER_NOT_FOUND', status: 400 } as const;
    if (customer.repId !== repId) return { error: 'العميل ده مش من قائمتك — المكتب هو اللي بيحدد مين يخدم كل عميل.', code: 'CUSTOMER_NOT_YOURS', status: 403 } as const;
    if (!customer.active) return { error: 'العميل متوقف. لو الطلبية دي لازم تمشي، خلّي المكتب يرجّعه من شاشة العملاء.', code: 'CUSTOMER_INACTIVE', status: 409 } as const;
    return { customer } as const;
  }

  app.post('/api/orders', repOnly, (req, res) => {
    const parsed = newOrder.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات الطلبية غير صحيحة.', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) }); return; }
    const data = parsed.data;
    // The phone's first send omits recordedAt but its durable offline replay adds it.
    // Compare the normalized business payload; legacy orders have no original fingerprint.
    const { recordedAt: _recordedAt, ...identity } = data;
    const requestHash = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const duplicateOrder = () => {
      const old = store.get(`SELECT o.user_id AS userId,r.request_hash AS requestHash FROM orders o
        LEFT JOIN order_create_requests_v1 r ON r.order_id=o.id WHERE o.id=?`, data.id);
      if (!old) return 0;
      return old.userId === res.locals.user.id && (!old.requestHash || old.requestHash === requestHash) ? 1 : -1;
    };
    const existing = duplicateOrder();
    if (existing) {
      if (existing < 0) { res.status(409).json({ error: 'معرّف الطلبية مستخدم لبيانات مختلفة.', code: 'ORDER_REQUEST_CONFLICT' }); return; }
      res.status(200).json({ order: orderRow(data.id, 'rep'), duplicate: true }); return;
    }
    const now = Date.now();
    let sentAt: number | null = null;
    let offline = false;
    if (data.send) {
      if (data.recordedAt !== undefined) {
        const at = Number(data.recordedAt);
        // No shift check here, on purpose: an order agreed by phone from the road never opened a
        // visit and must not need one — only the seven-day timestamp guard applies.
        const reason = at > now + 60000 ? 'الوقت المرسل في المستقبل.'
          : at < now - OFFLINE_WINDOW_MS ? 'الطلبية أقدم من ٧ أيام، مش ممكن تتبعت بأثر رجعي.' : '';
        if (reason) { res.status(422).json({ error: `الطلبية المتأخرة مرفوضة: ${reason}`, code: 'OFFLINE_ORDER_REJECTED' }); return; }
        sentAt = at; offline = true;
      } else sentAt = now;
    }
    let noticeId = 0, replay = false;
    try {
      store.transaction(() => {
        const locked = duplicateOrder();
        if (locked === 1) { replay = true; return; }
        if (locked === -1) throw Object.assign(new Error('معرّف الطلبية مستخدم لبيانات مختلفة.'), { statusCode: 409, code: 'ORDER_REQUEST_CONFLICT', orderGate: true });
        const gate = orderCustomerGate(res.locals.user.id, data.customerId);
        if ('error' in gate) throw Object.assign(new Error(gate.error), { statusCode: gate.status ?? 400, code: gate.code, orderGate: true });
        if (data.visitId !== undefined && !store.get('SELECT id FROM visits WHERE id=? AND user_id=? AND customer_id=?', data.visitId, res.locals.user.id, data.customerId))
          throw Object.assign(new Error('الزيارة المرتبطة مش لنفس العميل في سجلّك — اختار زيارته، أو ابعت الطلبية من غير ربط.'), { statusCode: 400, code: 'VISIT_NOT_YOURS', orderGate: true });
        const lines = data.lines.length ? resolveOrderLines(data.lines) : { resolved: [] };
        if ('error' in lines) throw Object.assign(new Error(lines.error), { statusCode: 400, code: 'ORDER_LINES', orderGate: true });
        store.run(`INSERT INTO orders(id,user_id,customer_id,visit_id,status,notes,recommendation,recorded_offline,created_at,updated_at,sent_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`, data.id, res.locals.user.id, data.customerId, data.visitId ?? null,
          data.send ? 'sent' : 'draft', data.notes, data.recommendation, offline ? 1 : 0, now, now, sentAt);
        store.run('INSERT INTO order_create_requests_v1(order_id,request_hash) VALUES(?,?)',data.id,requestHash);
        lines.resolved.forEach((line, index) => store.run(`INSERT INTO order_lines(id,order_id,position,product_id,product_name,unit,unit_size,qty,notes,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`, randomUUID(), data.id, index, line.productId, line.name, line.unit, line.unitSize, line.qty, line.notes, now));
        store.audit(res.locals.user.id, offline ? 'order.create_offline' : 'order.create',
          { orderId: data.id, customerId: data.customerId, ...(data.visitId ? { visitId: data.visitId } : {}), lines: lines.resolved.length, send: data.send });
        if (data.send) {
          store.audit(res.locals.user.id, 'order.notification', { orderId: data.id });
          noticeId = Number(store.get('SELECT last_insert_rowid() AS id')!.id);
        }
      });
    } catch (error) {
      if ((error as any)?.orderGate) { res.status((error as any).statusCode).json({ error: (error as Error).message, code: (error as any).code }); return; }
      throw error;
    }
    if (replay) { res.status(200).json({ order: orderRow(data.id, 'rep'), duplicate: true }); return; }
    if (data.send) {
      const notice = { ...orderRow(data.id, 'office'), noticeId };
      io.to('admins').emit('order', notice);
      notifyAdminsOfNewOrder(notice);
    }
    invalidateKpis(); broadcast();
    res.status(201).json({ order: orderRow(data.id, 'rep'), duplicate: false, ...(offline ? { recordedOffline: true } : {}) });
  });

  app.patch('/api/orders/:id', repOnly, (req, res) => {
    const parsed = patchOrder.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات التعديل غير صحيحة.' }); return; }
    if (parsed.data.notes === undefined && parsed.data.lines === undefined) { res.status(400).json({ error: 'مفيش حاجة تتعدّل — ابعث ملاحظات أو سطور.' }); return; }
    const order = store.get('SELECT id, user_id AS userId, status FROM orders WHERE id=?', String(req.params.id)) as { id: string; userId: string; status: string } | undefined;
    if (!order || order.userId !== res.locals.user.id) { res.status(404).json({ error: 'الطلبية غير موجودة.' }); return; }
    // Once it is in the office's queue the sheet cannot change it: a priced number standing under a
    // rewritten line is worse than no pricing at all. Anything else that must change is a new order.
    if (order.status !== 'draft') { res.status(409).json({ error: 'الطلبية اتبعتت بالفعل — اللي اتبعت ما بيتعدلش. لو فيها غلط اكتب طلبية جديدة، وبلّغ المكتب.', code: 'ORDER_SENT' }); return; }
    const now = Date.now();
    try {
      store.transaction(() => {
        // Recheck under the write lock: another server can send the draft after the earlier read.
        const locked = store.get('SELECT user_id AS userId,status FROM orders WHERE id=?', order.id);
        if (!locked || locked.userId !== res.locals.user.id) throw Object.assign(new Error('الطلبية غير موجودة.'), { statusCode: 404, orderGate: true });
        if (locked.status !== 'draft') throw Object.assign(new Error('الطلبية اتبعتت بالفعل — اللي اتبعت ما بيتعدلش. لو فيها غلط اكتب طلبية جديدة، وبلّغ المكتب.'), { statusCode: 409, code: 'ORDER_SENT', orderGate: true });
        if (parsed.data.notes !== undefined) store.run('UPDATE orders SET notes=?, updated_at=? WHERE id=?', parsed.data.notes, now, order.id);
        else store.run('UPDATE orders SET updated_at=? WHERE id=?', now, order.id);
        if (parsed.data.lines !== undefined) {
          const lines = resolveOrderLines(parsed.data.lines);
          if ('error' in lines) throw Object.assign(new Error(lines.error), { statusCode: 400, orderLines: true });
          store.run('DELETE FROM order_lines WHERE order_id=?', order.id);
          lines.resolved.forEach((line, index) => store.run(`INSERT INTO order_lines(id,order_id,position,product_id,product_name,unit,unit_size,qty,notes,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`, randomUUID(), order.id, index, line.productId, line.name, line.unit, line.unitSize, line.qty, line.notes, now));
        }
        store.audit(res.locals.user.id, 'order.edit', { orderId: order.id, fields: Object.keys(parsed.data) });
      });
    } catch (error) {
      if ((error as any)?.orderGate) { res.status((error as any).statusCode).json({ error: (error as Error).message, code: (error as any).code }); return; }
      if ((error as any)?.orderLines) { res.status(400).json({ error: (error as Error).message, code: 'ORDER_LINES' }); return; }
      throw error;
    }
    // A draft that was just rewritten is part of what the page counts; without this the office
    // could read the previous lines' figures for up to the cache window after the edit.
    invalidateKpis(); broadcast();
    res.json({ order: orderRow(order.id, 'rep') });
  });

  app.post('/api/orders/:id/send', repOnly, (req, res) => {
    const parsed = sendOrder.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات الإرسال غير صحيحة.' }); return; }
    const order = store.get('SELECT id, user_id AS userId, status FROM orders WHERE id=?', String(req.params.id)) as { id: string; userId: string; status: string } | undefined;
    if (!order || order.userId !== res.locals.user.id) { res.status(404).json({ error: 'الطلبية غير موجودة.' }); return; }
    // A replayed send of an order that is already in the queue did its job the first time.
    if (order.status !== 'draft') { res.json({ order: orderRow(order.id, 'rep'), duplicate: true }); return; }
    const now = Date.now();
    let sentAt = now;
    let offline = false;
    if (parsed.data.recordedAt !== undefined) {
      const at = Number(parsed.data.recordedAt);
      const reason = at > now + 60000 ? 'الوقت المرسل في المستقبل.'
        : at < now - OFFLINE_WINDOW_MS ? 'الطلبية أقدم من ٧ أيام، مش ممكن تتبعت بأثر رجعي.' : '';
      if (reason) { res.status(422).json({ error: `الطلبية المتأخرة مرفوضة: ${reason}`, code: 'OFFLINE_ORDER_REJECTED' }); return; }
      sentAt = at; offline = true;
    }
    // The status rides in the WHERE: two devices pressing send at once produce one queue entry, not two.
    let moved = false, noticeId = 0;
    try { store.transaction(() => {
      // Validate the current draft, its customer and items under the same lock as sending it.
      // Otherwise a concurrent edit or reassignment can invalidate the earlier checks.
      const locked = store.get('SELECT user_id AS userId,status,customer_id AS customerId FROM orders WHERE id=?', order.id);
      if (!locked || locked.userId !== res.locals.user.id) throw Object.assign(new Error('الطلبية غير موجودة.'), { statusCode: 404, orderGate: true });
      if (locked.status !== 'draft') return;
      const gate = orderCustomerGate(res.locals.user.id, String(locked.customerId));
      if ('error' in gate) throw Object.assign(new Error(gate.error), { statusCode: gate.status ?? 400, code: gate.code, orderGate: true });
      const draftLines = orderLineRows(order.id, false) as Array<{ productId: string; qty: number; notes: string }>;
      const validLines = resolveOrderLines(draftLines);
      if ('error' in validLines) throw Object.assign(new Error(validLines.error), { statusCode: 400, code: 'ORDER_LINES', orderGate: true });
      moved = Number(store.run(`UPDATE orders SET status='sent', sent_at=?, recorded_offline=MAX(recorded_offline, ?), updated_at=? WHERE id=? AND status='draft'`,
        sentAt, offline ? 1 : 0, now, order.id).changes) > 0;
      if (!moved) return;
      store.audit(res.locals.user.id, offline ? 'order.send_offline' : 'order.send', { orderId: order.id });
      store.audit(res.locals.user.id, 'order.notification', { orderId: order.id });
      noticeId = Number(store.get('SELECT last_insert_rowid() AS id')!.id);
    }); } catch (error) {
      if ((error as any)?.orderGate) { res.status((error as any).statusCode).json({ error: (error as Error).message, code: (error as any).code }); return; }
      throw error;
    }
    if (!moved) { res.json({ order: orderRow(order.id, 'rep'), duplicate: true }); return; }
    const notice = { ...orderRow(order.id, 'office'), noticeId };
    io.to('admins').emit('order', notice);
    notifyAdminsOfNewOrder(notice);
    invalidateKpis(); broadcast();
    res.json({ order: orderRow(order.id, 'rep'), duplicate: false });
  });

  // The in-app inbox survives missed push delivery and is visible only to the order's engineer.
  app.get('/api/me/order-invoice-notices', repOnly, (_req,res) => {
    const notices=store.all(`SELECT n.order_id AS orderId,c.name AS customerName,n.created_at AS createdAt
      FROM order_invoice_notices_v1 n JOIN orders o ON o.id=n.order_id JOIN customers c ON c.id=o.customer_id
      WHERE n.user_id=? AND n.read_at IS NULL ORDER BY n.created_at,n.order_id LIMIT 100`,res.locals.user.id);
    res.setHeader('Cache-Control','private, no-store');res.json({notices});
  });
  app.post('/api/me/order-invoice-notices/:orderId/read', repOnly, (req,res) => {
    const changed=store.run('UPDATE order_invoice_notices_v1 SET read_at=COALESCE(read_at,?) WHERE order_id=? AND user_id=?',Date.now(),String(req.params.orderId),res.locals.user.id);
    if(!changed.changes){res.status(404).json({error:'التنبيه غير موجود.'});return;}
    res.json({ok:true});
  });

  app.get('/api/orders', auth, (req, res) => {
    const isAdmin = res.locals.user.role === 'admin';
    const where: string[] = []; const params: any[] = [];
    if (!isAdmin) { where.push('o.user_id=?'); params.push(res.locals.user.id); }
    // Drafts belong to the engineer until he sends them; the office never sees unfinished work.
    if (isAdmin) where.push("o.status<>'draft'");
    const status = req.query.status === undefined ? '' : String(req.query.status);
    if (status && !['draft', 'sent', 'priced'].includes(status)) { res.status(400).json({ error: 'حالة الطلبية غير صحيحة.' }); return; }
    if (isAdmin && status==='sent') {
      where.push("o.status IN ('sent','priced')");
      where.push('NOT EXISTS(SELECT 1 FROM office_sales_v1 s WHERE s.order_id=o.id) AND NOT EXISTS(SELECT 1 FROM cancelled_orders_v1 c WHERE c.order_id=o.id)');
    } else if (status) { where.push('o.status=?'); params.push(status); }
    if (isAdmin && typeof req.query.repId === 'string' && req.query.repId) { where.push('o.user_id=?'); params.push(String(req.query.repId)); }
    if (req.query.q !== undefined && typeof req.query.q !== 'string') { res.status(400).json({error:'راجع عبارة البحث.'}); return; }
    const orderSearch = foldSearch(String(req.query.q ?? ''));
    if (orderSearch.length > 120) { res.status(400).json({error:'عبارة البحث طويلة جدًا.'}); return; }
    if (orderSearch) {
      where.push(`(instr(${searchColumn('c.name')},lower(?))>0 OR instr(${searchColumn('c.phone')},?)>0 OR instr(${searchColumn('COALESCE(u.name,o.rep_name_snapshot)')},lower(?))>0 OR instr(lower(o.id),lower(?))>0 OR instr(${searchColumn('o.recommendation')},lower(?))>0 OR EXISTS(SELECT 1 FROM order_lines ol WHERE ol.order_id=o.id AND instr(${searchColumn('ol.product_name')},lower(?))>0))`);
      params.push(...Array(6).fill(orderSearch));
    }
    const rawLimit = req.query.limit === undefined ? '100' : String(req.query.limit);
    const rawOffset = req.query.offset === undefined ? '0' : String(req.query.offset);
    if (!/^\d{1,6}$/.test(rawLimit) || Number(rawLimit) < 1 || !/^\d{1,9}$/.test(rawOffset)) {
      res.status(400).json({ error: 'عدد الطلبيات أو رقم الصفحة غير صحيح.' }); return;
    }
    const limit = Math.min(300, Number(rawLimit));
    const offset = Number(rawOffset);
    // Oldest sent orders first so a busy office never starves the oldest request.
    const sort = isAdmin && status === 'sent' ? 'o.sent_at ASC, o.id ASC' : 'o.created_at DESC, o.id DESC';
    const rows = store.all(`${ORDER_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${sort} LIMIT ? OFFSET ?`, ...params, limit + 1, offset) as Array<Record<string, any>>;
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    res.setHeader('Cache-Control', 'private, no-store');
    const orders = rows.map(row => orderRow(String(row.id), isAdmin ? 'office' : 'rep')!);
    res.json({ orders, hasMore });
  });

  // Keep the old endpoint as an explicit rejection so cached office clients cannot price an order.
  // Previously recorded prices remain untouched for audit and old pending sale retries.
  app.post('/api/orders/:id/price', adminOnly, (_req, res) => {
    res.status(410).json({error:'تسعير الطلبية متوقف. فريق المبيعات يكتب السعر عند تسجيل الفاتورة.',code:'ORDER_PRICING_DISABLED'});
  });

  /**
   * Take a sent order out of the queue without writing an invoice for it.
   *
   * The office queue is «sent or priced with no invoice yet», and that set used to only ever shrink
   * by invoicing. An order the customer cancelled before the office wrote it up — or one sent to
   * the wrong customer — sat in the queue, in the «الطلبيات (N مستنية)» tab, and in the daily alert
   * «طلبيات مستنية فاتورة» for the rest of the installation's life. The count is how the office
   * decides what still needs a phone call, so a queue that only grows is a queue nobody reads.
   *
   * The row stays. The order was an agreement somebody made, and the cancellation is a decision
   * somebody signs: `cancelled_orders_v1` keeps the reason and the actor beside it, and every
   * queue query excludes it from then on. Deleting the row instead would erase the answer to
   * «مين وافق على الطلبية دي؟» — which is exactly the question that gets asked later.
   *
   * Refused once an invoice exists: then the sale is the record, and the invoice's own correction
   * routes are what undo it. Managers cancel orders in the queue; the engineer may withdraw his own
   * order only while it is still a draft (that is `DELETE`-shaped, and draft orders never reach the
   * office), so this route is the office's.
   */
  app.post('/api/orders/:id/cancel', adminOnly, (req, res) => {
    const parsed = z.object({ reason: z.string().trim().min(5).max(500) }).strict().safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'اكتب سبب إلغاء الطلبية (٥ أحرف على الأقل).', code: 'CANCEL_REASON' }); return; }
    const order = store.get('SELECT id, user_id AS userId, customer_id AS customerId, status FROM orders WHERE id=?', String(req.params.id)) as { id: string; userId: string | null; customerId: string; status: string } | undefined;
    if (!order) { res.status(404).json({ error: 'الطلبية غير موجودة.' }); return; }
    if (order.status === 'draft') { res.status(409).json({ error: 'الطلبية لسه مسودة على هاتف المهندس — مش في قائمة المكتب.', code: 'ORDER_DRAFT' }); return; }
    if (store.get('SELECT id FROM office_sales_v1 WHERE order_id=?', order.id)) {
      res.status(409).json({ error: 'الطلبية دي اتسجّلت لها فاتورة. الفاتورة هي المستند دلوقتي — اعمل مرتجع بيع من شاشة التصحيح.', code: 'ORDER_INVOICED' }); return;
    }
    const outcome: { value: 'ok' | 'already' } = { value: 'ok' };
    store.transaction(() => {
      // Recheck under the write lock: an invoice may have been written between the read and here.
      if (store.get('SELECT 1 FROM cancelled_orders_v1 WHERE order_id=?', order.id)) { outcome.value = 'already'; return; }
      if (store.get('SELECT id FROM office_sales_v1 WHERE order_id=?', order.id)) throw Object.assign(new Error('الطلبية دي اتسجّلت لها فاتورة.'), { orderCancel: true, statusCode: 409 });
      // Freeze the order so nothing re-reads it as still waiting: the queue queries all exclude a
      // cancelled row, and `updated_at` is what an office screen sorts by.
      store.run('INSERT INTO cancelled_orders_v1(order_id,actor_id,reason,created_at) VALUES(?,?,?,?)',
        order.id, res.locals.user.id, parsed.data.reason, Date.now());
      store.run('UPDATE orders SET updated_at=? WHERE id=?', Date.now(), order.id);
      store.audit(res.locals.user.id, 'order.cancel', { orderId: order.id, customerId: order.customerId, repId: order.userId, reason: parsed.data.reason });
    });
    if (outcome.value === 'already') { res.json({ ok: true, duplicate: true, orderId: order.id }); return; }
    invalidateKpis(); broadcast();
    res.json({ ok: true, duplicate: false, orderId: order.id });
  });

  /**
   * Remove one visit row.
   *
   * The reasons are mundane and real: a check-in typed for the wrong customer, and a visit left
   * open by a phone that died, which blocks the next check-in with «لديك زيارة مفتوحة» while the
   * engineer is standing at the next door. Managers only: an engineer deleting his own field
   * record would be deleting the evidence, not fixing the mistake.
   */
  app.delete('/api/visits/:id', adminOnly, (req, res) => {
    const visit = visitRow(String(req.params.id));
    if (!visit) { res.status(404).json({ error: 'الزيارة غير موجودة.' }); return; }
    let deleted = false;
    store.transaction(() => {
      const locked = visitRow(String(visit.id));
      if (!locked) return;
      store.run('DELETE FROM visits WHERE id=?', locked.id);
      store.audit(res.locals.user.id, 'visit.delete', { visitId: locked.id, repId: locked.userId, status: locked.status });
      deleted = true;
    });
    if (!deleted) { res.status(404).json({ error: 'الزيارة غير موجودة.' }); return; }
    io.to('admins').emit('visit', { id: visit.id, deleted: true });
    invalidateKpis(); broadcast();
    res.json({ ok: true, visit: { id: visit.id, userId: visit.userId, customerName: visit.customerName } });
  });

  app.get('/api/visits', auth, (req, res) => {
    const isAdmin = res.locals.user.role === 'admin';
    if (req.query.date !== undefined && (typeof req.query.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(req.query.date))) { res.status(400).json({ error: 'التاريخ غير صحيح.' }); return; }
    if (req.query.status !== undefined && req.query.status !== 'open' && req.query.status !== 'closed') { res.status(400).json({ error: 'حالة الزيارة غير صحيحة.' }); return; }
    const date = typeof req.query.date === 'string' ? req.query.date : undefined;
    const status = req.query.status === 'open' || req.query.status === 'closed' ? req.query.status : undefined;
    const repId = isAdmin && typeof req.query.repId === 'string' ? req.query.repId : undefined;
    if (date) {
      try { dayBounds(date, config.timezone); } catch { res.status(400).json({ error: 'التاريخ غير صحيح.' }); return; }
      if (startsInFuture(date)) { res.status(400).json(DATE_FUTURE); return; }
    }
    // The engineer app's screen is titled "زيارات اليوم" and asks without a date, so it used to
    // list — and count — every visit the account ever recorded. Yesterday's visits belong to
    // `?date=`, and the manager's feed still spans everything unless a date is given.
    const scopeDate = date ?? (isAdmin ? undefined : localDate(config.timezone));
    const filter = { userId: isAdmin ? repId : res.locals.user.id, date: scopeDate, status };
    // The manager feed is paged, with a total so no records are silently hidden. Existing
    // clients still get the first 300; an explicit day for an engineer is also bounded.
    if (isAdmin || date) {
      const rawOffset = req.query.offset;
      if (rawOffset !== undefined && (typeof rawOffset !== 'string' || !/^\d+$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset)))) {
        res.status(400).json({ error: 'رقم الصفحة غير صحيح.' }); return;
      }
      const revision = String(store.get('SELECT revision FROM visits_revision_v1 WHERE id=1')!.revision);
      if (req.query.revision !== undefined && (typeof req.query.revision !== 'string' || !/^\d+$/.test(req.query.revision))) {
        res.status(400).json({ error: 'نسخة الزيارات غير صحيحة.' }); return;
      }
      if (req.query.revision !== undefined && req.query.revision !== revision) {
        res.status(409).json({ code: 'VISITS_CHANGED', error: 'تغير سجل الزيارات أثناء التنقل؛ أعد التحميل من البداية.' }); return;
      }
      const offset = Number(rawOffset ?? 0), limit = 300;
      const visits = listVisits(filter, { limit, offset });
      const total = countVisits(filter);
      if (String(store.get('SELECT revision FROM visits_revision_v1 WHERE id=1')!.revision) !== revision) {
        res.status(409).json({ code: 'VISITS_CHANGED', error: 'تغير سجل الزيارات أثناء التنقل؛ أعد التحميل من البداية.' }); return;
      }
      res.json({ visits, total, offset, limit, revision }); return;
    }
    // Keep all today's rows and every actionable older row still in retention. The phone must
    // be able to finish an old result or open visit even after weeks or a backlog of 50.
    const visits = listVisits(filter);
    const wantsOpen = status !== 'closed';
    const wantsPending = status !== 'open';
    const extraSql = wantsOpen && wantsPending ? `(v.status='open' OR ${PENDING_RESULT_SQL})`
      : wantsOpen ? "v.status='open'" : PENDING_RESULT_SQL;
    const pending = store.all(`${VISIT_SELECT} WHERE v.user_id=? AND ${extraSql} ORDER BY v.checked_in_at DESC,v.id DESC`,
      res.locals.user.id).map(asVisit) as Array<Record<string, any>>;
    const seen = new Set(visits.map(visit => String(visit.id)));
    const missing = pending.filter(visit => !seen.has(String(visit.id)));
    const merged: Array<Record<string, any>> = missing.length
      ? [...missing, ...(visits as Array<Record<string, any>>)].sort((a, b) => Number(b.checkedInAt) - Number(a.checkedInAt))
      : (visits as Array<Record<string, any>>);
    res.json({ visits: merged });
  });
  app.get('/api/me/summary', repOnly, (req, res) => {
    const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : localDate(config.timezone);
    let bounds;
    try { bounds = dayBounds(date, config.timezone); } catch { res.status(400).json({ error: 'التاريخ غير صحيح.' }); return; }
    const user = res.locals.user;
    // For today the figures come from the snapshot the live view already keeps warm, instead of
    // walking the whole day again on every poll. Any other date is computed on demand, because
    // the snapshot only ever describes today.
    const isToday = date === localDate(config.timezone);
    const snapshot = isToday ? repSnapshot(user) : null;
    const distance = snapshot
      ? {
          meters: snapshot.distanceMeters,
          points: snapshot.pointCount,
          first: (store.get('SELECT MIN(recorded_at) AS at FROM locations WHERE user_id=? AND recorded_at>=? AND recorded_at<?', user.id, bounds.start, bounds.end)?.at ?? null) as number | null,
          last: snapshot.location?.recordedAt ?? null,
          lastAccuracy: snapshot.location?.accuracy ?? null,
        }
      : dayDistance(user.id, bounds.start, bounds.end);
    // Aggregates must cover the whole day, not the display page. The separate open-row lookup
    // also avoids dropping an old open visit behind a large number of newer closed visits.
    const stats = store.get(`SELECT COUNT(*) AS total, SUM(CASE WHEN status='closed' THEN 1 ELSE 0 END) AS completed,
      AVG(CASE WHEN status='closed' AND auto_closed=0 THEN duration_seconds END) AS average
      FROM visits WHERE user_id=? AND checked_in_at>=? AND checked_in_at<?`, user.id, bounds.start, bounds.end)!;
    // Today's screen must expose the currently actionable visit even across midnight. A past
    // date still describes only that day; it must not leak the current visit into old summaries.
    const open = asVisit(isToday
      ? store.get(`${VISIT_SELECT} WHERE v.user_id=? AND v.status='open' ORDER BY v.checked_in_at DESC,v.id DESC LIMIT 1`, user.id)
      : store.get(`${VISIT_SELECT} WHERE v.user_id=? AND v.status='open' AND v.checked_in_at>=? AND v.checked_in_at<? ORDER BY v.checked_in_at DESC,v.id DESC LIMIT 1`, user.id, bounds.start, bounds.end)) || null;
    const avgVisitSeconds = stats.average == null ? null : Math.round(Number(stats.average));
    const collections = store.get("SELECT COUNT(*) AS c, COALESCE(SUM(amount),0) AS total FROM reports WHERE user_id=? AND type='collection' AND created_at>=? AND created_at<?", user.id, bounds.start, bounds.end);
    const daily = store.get('SELECT id, status, created_at AS createdAt FROM daily_reports WHERE user_id=? AND report_date=?', user.id, date);
    const shift = store.get('SELECT * FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', user.id);
    res.json({
      date, timezone: config.timezone, shift: shift || null,
      // The app tells the engineer how long the data is kept; it has to ask, because the
      // number lives in the server config (and used to be hard-coded as "30 days" in the UI).
      retentionDays: config.retentionDays,
      // The banner that asks for a stillness reason uses the server's threshold, not its own.
      idleReasonMinutes: config.idleReasonMinutes,
      distanceMeters: distance.meters, pointCount: distance.points, firstFixAt: distance.first, lastFixAt: distance.last, lastFixAccuracy: distance.lastAccuracy,
      visitsTotal: Number(stats.total), visitsCompleted: Number(stats.completed ?? 0), openVisit: open, avgVisitSeconds,
      collectionsCount: Number(collections?.c || 0), collectionAmount: Number(collections?.total || 0),
      dailyReport: daily || null,
    });
  });
  // ---- Manager view: exception alerts + per-representative KPIs ----
  app.get('/api/alerts', adminOnly, (_req, res) => {
    const now = Date.now();
    const today = localDate(config.timezone);
    const bounds = dayBounds(today, config.timezone);
    const alerts: Array<Record<string, any>> = [];
    const reps = store.all("SELECT * FROM users WHERE role='rep' AND active=1 AND id<>? ORDER BY name", DELETED_REP_ID);
    for (const rep of reps) {
      const shift = store.get('SELECT * FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', rep.id);
      const lastFix = store.get('SELECT recorded_at AS at, received_at AS receivedAt, battery FROM locations WHERE user_id=? ORDER BY recorded_at DESC, received_at DESC LIMIT 1', rep.id);
      const lastAt = lastFix?.at ? Number(lastFix.at) : null;
      // One threshold for the whole product (`STALE_GPS_MINUTES`, default 10): the map says
      // "لا إشارة" at exactly the moment this alert fires. `repSnapshot` publishes the same
      // per-engineer value, so a visit that widens the window here never leaves the map disagreeing.
      const openVisitRow = store.get("SELECT id FROM visits WHERE user_id=? AND status='open' ORDER BY checked_in_at DESC LIMIT 1", rep.id);
      const staleLimitMinutes = openVisitRow ? Math.max(config.staleGpsMinutes, VISIT_STALE_LIMIT_MINUTES) : config.staleGpsMinutes;
      const staleMs = staleLimitMinutes * 60000;
      // The excuse check. `last_seen` moves on any request from the phone, so a phone that reached
      // the API while its fixes stopped has a working network — the position is what broke. Without
      // this the manager had one word for a dead phone, a frozen app and a coverage hole, and every
      // one of them could be argued about after the fact.
      const silenceMs = lastAt ? now - lastAt : Number.POSITIVE_INFINITY;
      const presenceMs = rep.last_seen ? now - Number(rep.last_seen) : Number.POSITIVE_INFINITY;
      const gapKind = classifySilence({ silenceMs, limitMs: staleMs, presenceMs });
      if (shift && lastAt && gapKind !== 'ok') {
        const staleMinutes = Math.round(silenceMs / 60000);
        const seenMinutes = Number.isFinite(presenceMs) ? Math.max(1, Math.round(presenceMs / 60000)) : null;
        const battery = lastFix?.battery == null ? null : Number(lastFix.battery);
        const dying = battery !== null && battery <= LOW_BATTERY_PERCENT;
        alerts.push({
          id: `${rep.id}:stale`, level: 'warn', code: 'stale_gps', repId: rep.id, repName: rep.name,
          title: gapKind === 'gps_blocked' ? 'التطبيق بعت بس من غير نقاط موقع'
            : openVisitRow ? 'انقطاع في إرسال الموقع أثناء زيارة' : 'انقطاع في إرسال الموقع',
          detail: gapKind === 'gps_blocked'
            ? `التليفون واصِل للسيرفر${seenMinutes !== null ? ` (آخر طلب منه من ${elapsedMinutesText(seenMinutes)})` : ''} بس آخر نقطة موقع قبل ${elapsedMinutesText(staleMinutes)} — الشبكة شغالة والموقع هو المقطوع: اطلب من المهندس يفتح التطبيق ويسمح بالموقع.`
            : `آخر إشارة قبل ${elapsedMinutesText(staleMinutes)}${dying ? ` والبطارية وقتها ${battery}٪` : ''}${openVisitRow ? ` (زيارة مفتوحة، الحد ${staleLimitMinutes} دقيقة)` : ` (حد التنبيه ${staleLimitMinutes} دقيقة)`} — مفيش أي طلب من التليفون في الفترة دي، فمقفول أو مكان بلا شبكة.${dying ? ' الأرجح إنه فصل.' : ''}`,
          at: lastAt,
        });
      }
      // A phone that dies mid-shift loses the trail with it, and it announces that in advance:
      // every fix carries its battery level. Warn while there is still time to charge or close up.
      if (shift && lastAt && gapKind === 'ok' && lastFix?.battery != null && Number(lastFix.battery) <= LOW_BATTERY_PERCENT) {
        alerts.push({
          id: `${rep.id}:battery`, level: 'warn', code: 'low_battery', repId: rep.id, repName: rep.name,
          title: `بطارية الموبايل ${Math.round(Number(lastFix.battery))}٪`,
          detail: 'التليفون هيفصل والوردية لسه مفتوحة — اطلب الشحن أو ختم الوردية دلوقتي.',
          at: lastAt,
        });
      }
      // One threshold for the phone banner and this alert (`IDLE_REASON_MINUTES`, default 60).
      if (shift && lastAt && now - lastAt > config.idleReasonMinutes * 60000) {
        // A justification covers the window it was written in, so an engineer who explained
        // himself ten minutes ago is not alerted again straight away.
        const recentJustification = store.get('SELECT id FROM idle_reports WHERE user_id=? AND created_at>?', rep.id, now - (config.idleReasonMinutes + 10) * 60000);
        if (!recentJustification) {
          alerts.push({ id: `${rep.id}:idle`, level: 'warn', code: 'idle_without_reason', repId: rep.id, repName: rep.name, title: `سكون ${config.idleReasonMinutes} دقيقة بدون تبرير`, detail: `لا حركة منذ ${Math.round((now - lastAt) / 60000)} دقيقة ولم يُرسل تبرير وقوف.`, at: lastAt });
        }
      }
      if (shift && !lastAt && now - Number(shift.started_at) > 20 * 60000) {
        // Same distinction as above: an app that reached the API but produced no fix never had a
        // position to send, which is a permissions/GPS problem, not a coverage complaint.
        const talking = rep.last_seen && now - Number(rep.last_seen) <= PRESENT_FRESH_MS;
        alerts.push({
          id: `${rep.id}:nosignal`, level: 'warn', code: 'no_signal', repId: rep.id, repName: rep.name,
          title: talking ? 'وردية بدون أي إشارة رغم اتصال التطبيق' : 'وردية بدون أي إشارة',
          detail: talking
            ? 'بدأ الوردية ولم تُسجل أي نقطة موقع بعد، مع إن التليفون واصِل للسيرفر — صلاحية الموقع أو الـGPS هو المقطوع.'
            : 'بدأ الوردية ولم تُسجل أي نقطة موقع بعد.',
          at: Number(shift.started_at),
        });
      }
      const visitsToday = store.get('SELECT COUNT(*) AS c FROM visits WHERE user_id=? AND checked_in_at>=? AND checked_in_at<?', rep.id, bounds.start, bounds.end)!;
      const hasActivity = !!lastAt && lastAt >= bounds.start;
      if (hasActivity && Number(visitsToday.c) === 0 && now - bounds.start > 2 * 3600000) {
        alerts.push({ id: `${rep.id}:novisit`, level: 'info', code: 'no_visits', repId: rep.id, repName: rep.name, title: 'لا زيارات مسجلة اليوم', detail: 'المهندس في الميدان لكن لم يسجل أي زيارة اليوم.', at: bounds.start });
      }
      /*
       * A visit is a claim about being somewhere. The native app now drops fixes the OS marks as
       * simulated and reports that flag, but a modified/rooted client can still omit it — this is
       * not hardware attestation. The independent trail checks below remain useful: a visit far
       * from every fix of that morning, or two visits at the same coordinates to five decimals,
       * is worth a manager's attention even though it is not proof.
       */
      const dayVisits = store.all(`SELECT id, customer_name AS customerName, checked_in_at AS checkedInAt,
          in_lat AS lat, in_lng AS lng, in_accuracy AS accuracy FROM visits
          WHERE user_id=? AND checked_in_at>=? AND checked_in_at<? ORDER BY checked_in_at`, rep.id, bounds.start, bounds.end) as Array<Record<string, any>>;
      const offTrail: string[] = [];
      const seenPlaces = new Map<string, string>();
      for (const dayVisit of dayVisits) {
        if (dayVisit.lat === null || dayVisit.lng === null) continue;
        const place = `${Number(dayVisit.lat).toFixed(5)},${Number(dayVisit.lng).toFixed(5)}`;
        const twin = seenPlaces.get(place);
        if (twin) {
          alerts.push({
            id: `${rep.id}:sameplace:${dayVisit.id}`, level: 'info', code: 'same_visit_location', repId: rep.id, repName: rep.name,
            title: 'زيارتان في نفس الإحداثيات',
            detail: `زيارة «${dayVisit.customerName}» وزيارة «${twin}» مسجلتان على نفس النقطة بالظبط — راجع الموقع لو المسافة بينهم بعيدة.`,
            at: Number(dayVisit.checkedInAt),
          });
        } else seenPlaces.set(place, String(dayVisit.customerName));
        const near = store.get(`SELECT lat, lng FROM locations WHERE user_id=? AND recorded_at BETWEEN ? AND ?
            ORDER BY ABS(recorded_at-?) LIMIT 1`,
        rep.id, Number(dayVisit.checkedInAt) - 10 * 60000, Number(dayVisit.checkedInAt) + 10 * 60000, Number(dayVisit.checkedInAt)) as Record<string, any> | undefined;
        // No fix within ten minutes of the check-in at all is a gap, not a contradiction: the
        // phone may have been in a dead spot. Only a fix that *contradicts* the visit is alerted.
        if (near && haversine({ lat: Number(dayVisit.lat), lng: Number(dayVisit.lng) }, { lat: Number(near.lat), lng: Number(near.lng) }) > 2000) {
          offTrail.push(String(dayVisit.customerName));
        }
      }
      if (offTrail.length) {
        alerts.push({
          id: `${rep.id}:offtrail`, level: 'warn', code: 'visit_off_trail', repId: rep.id, repName: rep.name,
          title: 'زيارة مسجلة بعيدًا عن المسار',
          detail: `${offTrail.length} زيارة (${offTrail.slice(0, 3).join('، ')}) اتسجلت على بعد أكثر من ٢ كيلومتر من أقرب إشارة موقع في نفس الوقت — تُراجع مع المهندس.`,
          at: now,
        });
      }
      // An open visit is what hides "the engineer forgot to close it": the pair check-in /
      // check-out is the record the manager relies on, so an unclosed one must surface.
      const openVisit = store.get('SELECT id, customer_name AS customerName, checked_in_at AS checkedInAt FROM visits WHERE user_id=? AND status=? ORDER BY checked_in_at LIMIT 1', rep.id, 'open');
      if (openVisit) {
        const openMinutes = Math.max(0, Math.round((now - Number(openVisit.checkedInAt)) / 60000));
        if (openMinutes >= 180) {
          const hours = Math.floor(openMinutes / 60);
          const rest = openMinutes % 60;
          const hoursText = hours >= 3 && hours <= 10 ? `${hours} ساعات` : `${hours} ساعة`;
          alerts.push({
            id: `${rep.id}:openvisit`, level: 'warn', code: 'long_open_visit', repId: rep.id, repName: rep.name,
            title: 'زيارة مفتوحة منذ فترة طويلة',
            detail: `زيارة «${openVisit.customerName}» مفتوحة منذ ${hoursText}${rest ? ` و${rest} دقيقة` : ''} بدون تسجيل خروج.`,
            at: Number(openVisit.checkedInAt),
          });
        }
        if (!shift) {
          alerts.push({
            id: `${rep.id}:orphanvisit`, level: 'warn', code: 'open_visit_without_shift', repId: rep.id, repName: rep.name,
            title: 'زيارة مفتوحة بعد انتهاء الوردية',
            detail: `الوردية مغلقة وزيارة «${openVisit.customerName}» لسه مفتوحة — لازم تتقفل بحضور (check-out).`,
            at: Number(openVisit.checkedInAt),
          });
        }
      }
      const daily = store.get('SELECT id FROM daily_reports WHERE user_id=? AND report_date=?', rep.id, today);
      const localHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: config.timezone, hour: '2-digit', hourCycle: 'h23' }).format(now));
      if (hasActivity && !daily && localHour >= 16) {
        alerts.push({ id: `${rep.id}:daily`, level: 'warn', code: 'missing_daily_report', repId: rep.id, repName: rep.name, title: 'تقرير يومي غير مُرسل', detail: 'مر وقت العمل ولم يُرسل التقرير اليومي بعد.', at: bounds.start });
      }
    }
    // This is an operating-system signal reported by the installed app, not forensic proof:
    // modified/rooted clients can still lie. Keep it visible in the same manager alert feed so
    // a native mock-provider hit is investigated instead of silently discarded on the phone.
    const mockEvents = store.all(`SELECT e.id, e.created_at AS at, u.id AS repId, u.name AS repName
      FROM mock_location_events e JOIN users u ON u.id=e.user_id
      WHERE e.created_at>? AND u.active=1 ORDER BY e.created_at DESC LIMIT 100`, now - 24 * 3600000) as Array<Record<string, any>>;
    for (const event of mockEvents) alerts.push({
      id: `mock-location:${event.id}`, level: 'warn', code: 'mock_gps_detected', repId: String(event.repId), repName: String(event.repName),
      title: 'اكتُشف موقع مُحاكى من نظام التشغيل',
      detail: 'الهاتف أبلغ أن مزوّد الموقع وضع علامة «محاكى» على إشارة GPS. تم تجاهل النقطة؛ تحقّق من الجهاز مع المهندس.',
      at: Number(event.at),
    });
    // An order that waits is an agreement nobody wrote up: warn level, because a day of these is a
    // week of invoices the accounting team will chase by phone.
    const orderQueue = store.get("SELECT COUNT(*) AS c, MIN(o.sent_at) AS oldest FROM orders o WHERE o.status IN ('sent','priced') AND NOT EXISTS(SELECT 1 FROM office_sales_v1 s WHERE s.order_id=o.id) AND NOT EXISTS(SELECT 1 FROM cancelled_orders_v1 c WHERE c.order_id=o.id)") as { c: number; oldest: number | null } | undefined;
    if (Number(orderQueue?.c || 0) > 0) {
      alerts.push({ id: 'orders:queue', level: 'warn', code: 'orders_awaiting_pricing',
        title: 'طلبيات مستنية فاتورة', detail: `${Number(orderQueue!.c)} طلبية اتبعتت من الميدان ولسه ما اتسجلتش لها فاتورة.`, at: Number(orderQueue!.oldest ?? now) });
    }
    const staleReviews = store.get('SELECT COUNT(*) AS c FROM reports WHERE status=? AND created_at<?', 'new', now - 24 * 3600000)!;
    if (Number(staleReviews.c) > 0) {
      alerts.push({ id: 'reports:stale', level: 'info', code: 'stale_reviews', title: 'تقارير بانتظار المراجعة', detail: `${staleReviews.c} تقرير مضى عليه أكثر من ٢٤ ساعة.`, at: now });
    }
    const order = { warn: 0, info: 1 } as Record<string, number>;
    alerts.sort((a, b) => (order[a.level] - order[b.level]) || (b.at - a.at));
    res.json({ alerts, generatedAt: now, date: today });
  });
  app.get('/api/idle-reports', auth, (req, res) => {
    const isAdmin = res.locals.user.role === 'admin';
    // SQLite's LIMIT takes an integer. `Number('1.5')` is finite, so the old clamp passed 1.5 to
    // the driver and the manager's justification panel answered 500 instead of a page of rows.
    // Anything that is not a positive number falls back to the default page size.
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit) && requestedLimit >= 1
      ? Math.min(200, Math.floor(requestedLimit)) : 50;
    const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : undefined;
    let where = isAdmin ? '1=1' : 'idle_reports.user_id=?';
    const params: any[] = isAdmin ? [] : [res.locals.user.id];
    if (date) { try { const b = dayBounds(date, config.timezone); where += ' AND idle_reports.created_at>=? AND idle_reports.created_at<?'; params.push(b.start, b.end); } catch { res.status(400).json({ error: 'التاريخ غير صحيح.' }); return; } }
    if (isAdmin && typeof req.query.repId === 'string') { where += ' AND idle_reports.user_id=?'; params.push(req.query.repId); }
    const rows = store.all(`SELECT idle_reports.*, users.name AS repName FROM idle_reports JOIN users ON users.id=idle_reports.user_id WHERE ${where} ORDER BY idle_reports.created_at DESC LIMIT ?`, ...params, limit);
    res.json({ reports: rows.map(r => ({ id: r.id, userId: r.user_id, repName: r.repName, shiftId: r.shift_id, lat: r.lat, lng: r.lng, accuracy: r.accuracy, reason: r.reason, durationMinutes: r.duration_minutes, deviceId: r.device_id, createdAt: r.created_at })) });
  });
  app.post('/api/reps/:id/reset-device', adminOnly, (req, res) => {
    const user = store.get("SELECT * FROM users WHERE id=? AND role='rep'", String(req.params.id));
    if (!user) { res.status(404).json({ error: 'المهندس غير موجود.' }); return; }
    // A reset means the old phone may be lost. Revoke its sessions and close its shift before
    // clearing the binding; otherwise its still-valid token could reclaim the empty binding or
    // keep uploading locations into a shift the replacement phone just took over.
    store.transaction(() => {
      endShift(user.id);
      store.run('DELETE FROM sessions WHERE user_id=?', user.id);
      store.run('UPDATE users SET device_id=? WHERE id=?', '', user.id);
      store.run('DELETE FROM push_tokens WHERE user_id=?', user.id);
      store.audit(res.locals.user.id, 'rep.reset_device', { repId: user.id });
    });
    io.in(`user:${user.id}`).disconnectSockets(true);
    invalidateKpis(); broadcast();
    res.json({ ok: true });
  });
  /**
   * Replace a representative's password.
   *
   * The manager chooses every first password, and there is no email delivery in this
   * installation — so a forgotten password used to mean editing the database by hand while
   * the sign-in screen told the engineer to "ask the manager", who had no such button.
   * All of that account's sessions are dropped with the change.
   */
  const repPasswordSchema = z.object({ password: z.string().min(MIN_REP_PASSWORD_LENGTH).max(200) }).strict();
  app.post('/api/reps/:id/password', adminOnly, (req, res) => {
    const parsed = repPasswordSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'كلمة المرور الجديدة قصيرة — ١٠ أحرف على الأقل.', code: 'PASSWORD_TOO_SHORT' }); return; }
    const user = store.get("SELECT * FROM users WHERE id=? AND role='rep'", String(req.params.id));
    if (!user) { res.status(404).json({ error: 'المهندس غير موجود.' }); return; }
    const passwordHash = hashPassword(parsed.data.password);
    let changed = false;
    store.transaction(() => {
      if (!store.get("SELECT id FROM users WHERE id=? AND role='rep'", user.id)) return;
      store.run('UPDATE users SET password_hash=? WHERE id=?', passwordHash, user.id);
      // A new password means every device signed in with the old one loses access at once.
      store.run('DELETE FROM sessions WHERE user_id=?', user.id);
      store.audit(res.locals.user.id, 'rep.password_reset', { repId: user.id });
      changed = true;
    });
    if (!changed) { res.status(404).json({ error: 'المهندس غير موجود.' }); return; }
    io.in(`user:${user.id}`).disconnectSockets(true);
    res.json({ ok: true });
  });
  // ---- CSV helpers: standard RFC-4180 CSV (UTF-8 with a BOM) for integrations and scripts.
  // Excel users get the .xlsx endpoints instead — a CSV is interpreted with the machine's
  // locale delimiter and encoding, which is exactly what made the register look broken.
  function csvCell(value: unknown): string {
    let text = String(value ?? '');
    // Excel and Google Sheets treat a leading = + - @ (or tab/CR) as a formula. Customer and
    // engineer names are typed by hand, so an exported register must never execute them.
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }
  function csvDocument(header: string[], body: unknown[][]): string {
    return [header.map(csvCell).join(',')].concat(body.map(row => row.map(csvCell).join(','))).join('\r\n');
  }
  function sendCsv(res: { setHeader: (k: string, v: string) => void; send: (b: string) => void }, filename: string, header: string[], body: unknown[][]) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send('\uFEFF' + csvDocument(header, body));
  }
  // A real workbook is the reliable way to open Arabic data in Excel: the CSV delimiter and
  // the text encoding depend on the machine locale, so the same file looks fine on one PC and
  // like mojibake on another. .xlsx carries both inside the file.
  function sendXlsx(
    res: { setHeader: (k: string, v: string) => void; send: (b: Buffer) => void },
    filename: string, sheet: string, header: string[], body: CellValue[][], widths: number[],
  ) {
    const workbook = buildXlsx([header, ...body], { name: sheet, widths, headerRows: 1 });
    res.setHeader('Content-Type', XLSX_CONTENT_TYPE);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(workbook.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(workbook);
  }
  // Same order the dashboard shows: busiest engineer first, so the exported file matches
  // the table the manager is looking at.
  function byActivity<T extends { visits: number; dailyReports: number; reports: number; name: string }>(rows: T[]): T[] {
    return [...rows].sort((a, b) =>
      b.visits - a.visits || b.dailyReports - a.dailyReports || b.reports - a.reports || a.name.localeCompare(b.name, 'ar'));
  }
  /**
   * Activity days on the configured calendar, not UTC. A shift that ends after local midnight
   * used to add a phantom day: a 00:30 check-out is still 22:30 of the previous UTC date.
   * Buckets are 15 minutes wide so even half-hour offsets land on the right date.
   */
  const DAY_BUCKET_MS = 15 * 60000;
  function activeLocalDays(userId: string, start: number, end: number): number {
    const buckets = store.all(
      `SELECT MIN(recorded_at) AS at FROM locations WHERE user_id=? AND recorded_at>=? AND recorded_at<?
       GROUP BY recorded_at/${DAY_BUCKET_MS}`, userId, start, end,
    );
    const days = new Set<string>();
    for (const bucket of buckets) days.add(localDate(config.timezone, Number(bucket.at)));
    return days.size;
  }
  function kpiRows(from: string, to: string) {
    const start = dayBounds(from, config.timezone).start;
    const end = dayBounds(to, config.timezone).end;
    return store.all("SELECT * FROM users WHERE role='rep' AND id<>? ORDER BY name", DELETED_REP_ID).map(rep => {
      const distance = rangeDistance(rep.id, start, end);
      const visits = store.get(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN status='closed' THEN 1 ELSE 0 END) AS closed,
        AVG(CASE WHEN status='closed' AND auto_closed=0 THEN duration_seconds END) AS avgDuration
        FROM visits WHERE user_id=? AND checked_in_at>=? AND checked_in_at<?`, rep.id, start, end)!;
      // «تقارير ميدانية» must not count a receipt. `type='collection'` rows are money written by
      // an older build (the endpoint is closed now), and they were being added to both this
      // column and the «مبالغ ميدانية قديمة» column beside it — the same row counted twice, an
      // expense report inflating a count of reports. They still carry their amount below.
      const reportsRow = store.get("SELECT COUNT(*) FILTER (WHERE NOT (type='collection' AND amount>0)) AS c, COALESCE(SUM(CASE WHEN type='collection' THEN amount ELSE 0 END),0) AS collected FROM reports WHERE user_id=? AND created_at>=? AND created_at<?", rep.id, start, end)!;
      // The daily report belongs to the day it *covers* (`report_date`), not the moment it was
      // sent. An engineer who writes Monday's form on Tuesday morning — or whose shift runs past
      // midnight — used to move that report into the next day, and a report sent on the 1st for
      // the 30th landed in the wrong row of the monthly register the company files.
      const dailyRow = store.get('SELECT COUNT(*) AS c FROM daily_reports WHERE user_id=? AND report_date>=? AND report_date<=?', rep.id, from, to)!;
      const daysWithData = activeLocalDays(rep.id, start, end);
      const lastRow = store.get('SELECT MAX(recorded_at) AS at FROM locations WHERE user_id=?', rep.id)!;
      return {
        repId: rep.id, name: rep.name, color: rep.color, region: rep.region, active: !!rep.active,
        distanceMeters: distance.meters, pointCount: distance.points,
        visits: Number(visits.total || 0), visitsCompleted: Number(visits.closed || 0),
        // `0` is a real average (a visit closed in the same second), not "no visits": testing
        // it for truthiness turned it into `null`, and the table printed "—" instead of "أقل من دقيقة".
        avgVisitSeconds: visits.avgDuration == null ? null : Math.round(Number(visits.avgDuration)),
        reports: Number(reportsRow.c || 0),
        // Pounds, like every other money field this API sends and like the header the CSV and
        // the .xlsx print («مبالغ ميدانية قديمة (ج.م)»). It was sent in piasters while both
        // screens and both exports labelled it «ج.م», so an engineer who collected 500 read
        // «50,000» — a hundredfold error in the register the company files with its accountant,
        // and in the file it hands over.
        collected: Number(reportsRow.collected || 0) / 100,
        dailyReports: Number(dailyRow.c || 0), daysWithData,
        lastFixAt: lastRow.at ? Number(lastRow.at) : null,
      };
    });
  }
  function kpiRowsFor(from: string, to: string) {
    const key = `${from}|${to}`;
    const hit = kpiCache.get(key);
    if (hit && Date.now() - hit.at < KPI_CACHE_MS) return hit.rows;
    const rows = kpiRows(from, to);
    if (kpiCache.size > 24) kpiCache.clear();
    kpiCache.set(key, { at: Date.now(), rows });
    return rows;
  }
  /**
   * With a year of fixes on disk a caller could ask for a decade in one request: the loop walks
   * it day by day and SQLite runs on the request thread, so one such call stalls the whole team.
   * The register only ever needs a month; a year is the ceiling.
   */
  const MAX_RANGE_DAYS = 366;
  function rangeTooLong(from: string, to: string): boolean {
    const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
    return days > MAX_RANGE_DAYS;
  }
  const RANGE_ERROR = { error: `أقصى نطاق للتقارير ${MAX_RANGE_DAYS} يومًا. اختر فترة أقصر.`, code: 'RANGE_TOO_LARGE' };
  /**
   * A register asked about a day that has not happened yet.
   *
   * The KPI routes refused this first (a mistyped fiscal year produced a spreadsheet of zeros
   * under the requested year), but the same question can be asked of `/api/reports`,
   * `/api/daily-reports` and `/api/visits`, and each answered 200 with an empty list — which reads
   * exactly like a quiet day. One helper, one code, so the three do not drift apart again.
   */
  const DATE_FUTURE = { error: 'الفترة كلها بعد النهارده؛ مفيش بيانات تتقرأ منها. راجع السنة أو الشهر.', code: 'DATE_FUTURE' };
  const startsInFuture = (from: string | undefined, to?: string) => {
    const first = from ?? to;
    return !!first && first > localDate(config.timezone);
  };
  /**
   * The KPI range, resolved once for the page and for both exports.
   *
   * A date that is present but unreadable used to be replaced by *today* silently: a typo in a
   * fiscal-year export produced a file of today's numbers under a name that looked like the
   * requested range. A register answers the question it was asked or refuses it; only an absent
   * key falls back to the default day.
   */
  /**
   * One range parser for every register: the KPI page and all CSV/XLSX exports.
   *
   * A date that is present but unreadable used to be replaced by *today* silently in the KPI
   * routes: a typo in a fiscal-year export produced a file of today's numbers under a name that
   * looked like the requested range. A register answers the question it was asked or refuses it;
   * only an absent key falls back to the default day.
   */
  function dateRange(req: express.Request): { from: string; to: string } | { error: { error: string; code?: string } } {
    const today = localDate(config.timezone);
    const badDate = (value: unknown) => value !== undefined && !(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value));
    if (badDate(req.query.from) || badDate(req.query.to)) return { error: { error: 'التاريخ بصيغة YYYY-MM-DD.', code: 'DATE_INVALID' } };
    const from = typeof req.query.from === 'string' ? req.query.from : today;
    const to = typeof req.query.to === 'string' ? req.query.to : from;
    try { dayBounds(from, config.timezone); dayBounds(to, config.timezone); } catch { return { error: { error: 'نطاق التواريخ غير صحيح.', code: 'DATE_INVALID' } }; }
    if (to < from) return { error: { error: 'تاريخ النهاية قبل البداية.', code: 'DATE_ORDER' } };
    if (rangeTooLong(from, to)) return { error: RANGE_ERROR };
    // A range that begins after today cannot be a register: no visit, sale or fix exists in it
    // yet. It used to be answered with a full list of every engineer and a row of zeros, which
    // exports to a file that looks exactly like a quiet month — a mistyped fiscal year (2036 for
    // 2026) produced a spreadsheet of zeros with the requested year in its name. Today itself is
    // allowed because the day is still running.
    if (from > today) return { error: { error: 'الفترة كلها بعد النهارده؛ مفيش بيانات تتقرأ منها. راجع السنة أو الشهر.', code: 'DATE_FUTURE' } };
    return { from, to };
  }
  app.get('/api/kpis', adminOnly, (req, res) => {
    const range = dateRange(req);
    if ('error' in range) { res.status(400).json(range.error); return; }
    res.json({ from: range.from, to: range.to, timezone: config.timezone, rows: kpiRowsFor(range.from, range.to) });
  });
  const KPI_HEADER = ['المهندس', 'المنطقة', 'أيام النشاط', 'عدد الزيارات', 'متوسط الزيارة (دقيقة)', 'المسافة (كم)', 'التقارير', 'مبالغ ميدانية قديمة غير محاسبية (ج.م)', 'التقارير اليومية'];
  const KPI_WIDTHS = [26, 18, 12, 14, 16, 12, 12, 14, 14];
  function kpiExportRows(from: string, to: string): CellValue[][] {
    return byActivity(kpiRowsFor(from, to)).map(r => [
      r.name, r.region, r.daysWithData, r.visits, r.avgVisitSeconds ? Math.round(r.avgVisitSeconds / 60) : 0,
      Number((r.distanceMeters / 1000).toFixed(1)), r.reports, r.collected, r.dailyReports,
    ]);
  }
  app.get('/api/kpis.csv', adminOnly, (req, res) => {
    const range = dateRange(req);
    if ('error' in range) { res.status(400).json(range.error); return; }
    sendCsv(res, `elhelb-kpis-${range.from}_${range.to}.csv`, KPI_HEADER, kpiExportRows(range.from, range.to));
  });
  app.get('/api/kpis.xlsx', adminOnly, (req, res) => {
    const range = dateRange(req);
    if ('error' in range) { res.status(400).json(range.error); return; }
    sendXlsx(res, `elhelb-kpis-${range.from}_${range.to}.xlsx`, 'مؤشرات الأداء', KPI_HEADER, kpiExportRows(range.from, range.to), KPI_WIDTHS);
  });
  /**
   * The two registers the dashboard shows but could not export.
   *
   * A manager who has to justify a month to the owner needs the visits themselves and the
   * justifications for standing still — not a screenshot of a scrolling list.
   */
  const VISIT_HEADER = ['التاريخ', 'المهندس', 'العميل', 'النوع', 'الدخول', 'الخروج', 'المدة (دقيقة)', 'النتيجة', 'ملاحظات', 'من غير شبكة', 'بدون نتيجة'];
  const VISIT_WIDTHS = [12, 22, 26, 12, 18, 18, 14, 40, 30, 12, 12];
  const visitExportLabels = new Map<string,string>([
    ['visit','زيارة'],['order','طلبية'],['collection','تحصيل ميداني قديم'],
    ['note','ملاحظة'],['issue','مشكلة'],['other','أخرى'],
  ]);
  function visitExportRows(from: string, to: string, arabicLabels: boolean): unknown[][] {
    const start = dayBounds(from, config.timezone).start;
    const end = dayBounds(to, config.timezone).end;
    const rows = store.all(`${VISIT_SELECT} WHERE v.checked_in_at>=? AND v.checked_in_at<? ORDER BY v.checked_in_at`, start, end);
    // Built once, not once per row: a year of visits is tens of thousands of rows, and each
    // `new Intl.DateTimeFormat` in the old loop cost tens of microseconds inside a request that
    // blocked the whole server (single process) for seconds.
    const clock = new Intl.DateTimeFormat('ar-EG', { hour: '2-digit', minute: '2-digit', timeZone: config.timezone });
    return rows.map((row: any) => [
      localDate(config.timezone, Number(row.checkedInAt)),
      row.repName,
      row.customerName,
      arabicLabels ? (visitExportLabels.get(String(row.purpose)) ?? row.purpose) : row.purpose,
      clock.format(Number(row.checkedInAt)),
      row.checkedOutAt ? clock.format(Number(row.checkedOutAt)) : '',
      row.durationSeconds === null ? '' : Math.round(Number(row.durationSeconds) / 60),
      row.outcome,
      row.notes,
      Number(row.recordedOffline) ? 'نعم' : '',
      Number(row.pendingResult) ? 'نعم' : '',
    ]);
  }
  function exportRange(req: express.Request, res: express.Response, name: string, build: (from: string, to: string) => { header: string[]; rows: unknown[][]; widths?: number[] }) {
    const range = dateRange(req);
    if ('error' in range) { res.status(400).json(range.error); return; }
    const { from, to } = range;
    const table = build(from, to);
    if (name.endsWith('.xlsx')) {
      sendXlsx(res, `elhelb-${name.replace('.xlsx', '')}-${from}_${to}.xlsx`, 'السجل', table.header, table.rows as CellValue[][], table.widths ?? table.header.map(() => 16));
      return;
    }
    sendCsv(res, `elhelb-${name.replace('.csv', '')}-${from}_${to}.csv`, table.header, table.rows);
  }
  app.get('/api/visits.csv', adminOnly, (req, res) => {
    // Keep machine-readable codes for existing CSV integrations; humans can opt in to labels.
    exportRange(req, res, 'visits.csv', (from, to) => ({ header: VISIT_HEADER, rows: visitExportRows(from, to, req.query.labels === 'ar'), widths: VISIT_WIDTHS }));
  });
  app.get('/api/visits.xlsx', adminOnly, (req, res) => {
    exportRange(req, res, 'visits.xlsx', (from, to) => ({ header: VISIT_HEADER, rows: visitExportRows(from, to, true), widths: VISIT_WIDTHS }));
  });
  const IDLE_HEADER = ['التاريخ', 'المهندس', 'السبب', 'مدة السكون (دقيقة)'];
  app.get('/api/idle-reports.csv', adminOnly, (req, res) => {
    exportRange(req, res, 'idle-reports.csv', (from, to) => {
      const start = dayBounds(from, config.timezone).start;
      const end = dayBounds(to, config.timezone).end;
      const rows = store.all(`SELECT i.created_at AS createdAt, i.reason, i.duration_minutes AS minutes, u.name AS repName
        FROM idle_reports i JOIN users u ON u.id = i.user_id
        WHERE i.created_at>=? AND i.created_at<? ORDER BY i.created_at`, start, end);
      return {
        header: IDLE_HEADER,
        widths: [12, 22, 60, 16],
        rows: rows.map((row: any) => [
          localDate(config.timezone, Number(row.createdAt)), row.repName, row.reason, Number(row.minutes),
        ]),
      };
    });
  });
  // ---- Monthly register: visits + reports per month (international company requirement) ----
  function monthBounds(month: string) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('الشهر بصيغة YYYY-MM');
    const [y, m] = month.split('-').map(Number);
    if (m < 1 || m > 12) throw new Error('الشهر غير صحيح');
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const from = `${month}-01`;
    const to = `${month}-${String(lastDay).padStart(2, '0')}`;
    const start = dayBounds(from, config.timezone).start;
    const end = dayBounds(to, config.timezone).end;
    return { from, to, start, end };
  }
  function checkedMonthBounds(month: string, res: express.Response) {
    try {
      const bounds = monthBounds(month);
      // Same rule as the exported registers: a month that has not started yet has nothing to
      // report, and a zeroed page with the month's name on it reads as a real quiet month.
      if (bounds.from > localDate(config.timezone)) {
        res.status(400).json({ error: 'الشهر ده لسه ما بدأش؛ مفيش بيانات تتقرأ منه.', code: 'DATE_FUTURE' }); return null;
      }
      return bounds;
    }
    catch (error) {
      // Only date-validation failures are client errors; never return a raw exception message.
      const reason = error instanceof Error ? error.message : '';
      const messages: Record<string, string> = {
        'الشهر بصيغة YYYY-MM': 'الشهر بصيغة YYYY-MM',
        'الشهر غير صحيح': 'الشهر غير صحيح',
        'Invalid date': 'الشهر غير صحيح',
        'Invalid day': 'الشهر غير صحيح',
        'This calendar day does not exist in the configured timezone': 'الشهر غير صحيح',
      };
      if (Object.prototype.hasOwnProperty.call(messages, reason)) { res.status(400).json({ error: messages[reason] }); return null; }
      throw error;
    }
  }
  app.get('/api/monthly', adminOnly, (req, res) => {
    const month = typeof req.query.month === 'string' ? req.query.month : localDate(config.timezone).slice(0, 7);
    const bounds = checkedMonthBounds(month, res); if (!bounds) return;
    const { from, to } = bounds;
    const rows = byActivity(kpiRowsFor(from, to));
    res.json({ month, from, to, timezone: config.timezone, rows });
  });
  const MONTHLY_HEADER = ['المهندس', 'المنطقة', 'الشهر', 'عدد الزيارات', 'مكتملة', 'متوسط الزيارة (دقيقة)', 'المسافة (كم)', 'التقارير الميدانية', 'التقارير اليومية', 'مبالغ ميدانية قديمة غير محاسبية (ج.م)'];
  const MONTHLY_WIDTHS = [26, 18, 10, 12, 10, 16, 12, 14, 14, 14];
  function monthlyExportRows(month: string, from: string, to: string): CellValue[][] {
    return byActivity(kpiRowsFor(from, to)).map(r => [
      r.name, r.region, month, r.visits, r.visitsCompleted, r.avgVisitSeconds ? Math.round(r.avgVisitSeconds / 60) : 0,
      Number((r.distanceMeters / 1000).toFixed(1)), r.reports, r.dailyReports, r.collected,
    ]);
  }
  app.get('/api/monthly.csv', adminOnly, (req, res) => {
    const month = typeof req.query.month === 'string' ? req.query.month : localDate(config.timezone).slice(0, 7);
    const bounds = checkedMonthBounds(month, res); if (!bounds) return;
    const { from, to } = bounds;
    sendCsv(res, `elhelb-monthly-${month}.csv`, MONTHLY_HEADER, monthlyExportRows(month, from, to));
  });
  app.get('/api/monthly.xlsx', adminOnly, (req, res) => {
    const month = typeof req.query.month === 'string' ? req.query.month : localDate(config.timezone).slice(0, 7);
    const bounds = checkedMonthBounds(month, res); if (!bounds) return;
    const { from, to } = bounds;
    sendXlsx(res, `elhelb-monthly-${month}.xlsx`, `سجل ${month}`, MONTHLY_HEADER, monthlyExportRows(month, from, to), MONTHLY_WIDTHS);
  });
  // ---- Reports: the second core feature of the rep app ----
  // Check inside the insertion transaction. The guard outlives audit retention, and the audit
  // fallback also catches a retained deletion written by an older process during a rollout.
  const deletedReport = (action: 'report.delete' | 'daily_report.delete', id: string) => !!store.get(`
    SELECT 1 FROM report_deletion_guards WHERE action=? AND id_digest=report_id_digest(?)
    UNION ALL SELECT 1 FROM audit_log WHERE action IN ('report.delete','daily_report.delete') AND action=?
      AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.reportId') END=? LIMIT 1`, action, id, action, id);
  const deletedReportError = () => Object.assign(new Error('لا يمكن تأكيد التقرير: حُذف من سجل المكتب. البيانات ما زالت على الهاتف؛ راجع المكتب ولا تكررها.'),
    { statusCode: 409, code: 'REPORT_DELETED', reportGate: true });
  app.post('/api/reports', repOnly, (req, res) => {
    const parsed = newReport.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'راجع بيانات التقرير: النوع والعنوان مطلوبان.', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) }); return; }
    const data = parsed.data;
    const ownerId = res.locals.user.id;
    let duplicate = false;
    try { store.transaction(() => {
      if (deletedReport('report.delete', data.id)) throw deletedReportError();
      const old = reportRow(data.id);
      if (old && old.userId !== ownerId) throw Object.assign(new Error('معرّف التقرير مستخدم بالفعل.'), { statusCode: 409, code: 'REPORT_ID_IN_USE', reportGate: true });
      const same = old && old.type === data.type && old.title === data.title && old.body === data.body && old.customer === data.customer
        && old.amount === data.amount && old.lat === (data.location?.lat ?? null)
        && old.lng === (data.location?.lng ?? null) && old.accuracy === (data.location?.accuracy ?? null);
      if (data.type === 'collection' || (data.amount !== null && data.amount > 0)) {
        if (same) { duplicate = true; return; }
        throw Object.assign(new Error('التحصيل لفريق المبيعات فقط. التقرير لم يُسجّل ولم يُخصم مبلغ من حساب العميل؛ راجع المكتب وحدّث التطبيق.'), { statusCode: 403, code: 'FIELD_COLLECTION_DISABLED', reportGate: true });
      }
      if (old) {
        if (!same) throw Object.assign(new Error('معرّف التقرير مستخدم لبيانات مختلفة؛ راجع التقرير المحفوظ.'), { statusCode: 409, code: 'REPORT_ID_IN_USE', reportGate: true });
        duplicate = true; return;
      }
      const shift = store.get('SELECT id FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', ownerId);
      store.run(`INSERT INTO reports(id,user_id,shift_id,type,title,body,customer,amount,lat,lng,accuracy,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'new',?)`, data.id, ownerId, shift?.id || null, data.type, data.title, data.body, data.customer, data.amount,
        data.location?.lat ?? null, data.location?.lng ?? null, data.location?.accuracy ?? null, Date.now());
      store.audit(ownerId, 'report.create', { reportId: data.id, type: data.type });
    }); } catch (error) {
      if ((error as any)?.reportGate) { const e = error as any; res.status(e.statusCode).json({ error: e.message, code: e.code }); return; }
      throw error;
    }
    const report = reportRow(data.id);
    if (!duplicate) {
      io.to('admins').emit('report', report);
      invalidateKpis(); broadcast();
    }
    res.status(duplicate ? 200 : 201).json({ report, duplicate });
  });
  app.get('/api/reports', auth, (req, res) => {
    const isAdmin = res.locals.user.role === 'admin';
    const type = typeof req.query.type === 'string' && (REPORT_TYPES as readonly string[]).includes(req.query.type) ? req.query.type : undefined;
    const status = req.query.status === 'new' || req.query.status === 'reviewed' ? req.query.status : undefined;
    const repId = isAdmin && typeof req.query.repId === 'string' ? req.query.repId : undefined;
    const badDate = (value: unknown) => value !== undefined && !(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value));
    if (badDate(req.query.from) || badDate(req.query.to)) { res.status(400).json({ error: 'التاريخ بصيغة YYYY-MM-DD.' }); return; }
    const from = typeof req.query.from === 'string' ? req.query.from : undefined;
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;
    if (from && to && to < from) { res.status(400).json({ error: 'تاريخ النهاية قبل البداية.' }); return; }
    if ((from || to) && rangeTooLong(from ?? to!, to ?? from!)) { res.status(400).json(RANGE_ERROR); return; }
    try { for (const day of [from, to]) if (day) dayBounds(day, config.timezone); }
    catch { res.status(400).json({ error: 'التاريخ غير صحيح.' }); return; }
    if (startsInFuture(from, to)) { res.status(400).json(DATE_FUTURE); return; }
    // `Number(x) || default` would turn a deliberate `limit=0` into the default; an absent value and
    // a zero are different questions, so presence is checked rather than truthiness.
    const asked = (value: unknown, fallback: number) => {
      if (value === undefined || value === '') return fallback;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.floor(parsed) : fallback;
    };
    const limit = Math.min(500, Math.max(1, asked(req.query.limit, 300)));
    const offset = Math.max(0, Math.min(1_000_000, asked(req.query.offset, 0)));
    const rows = listReports({ userId: isAdmin ? undefined : res.locals.user.id, type, status, repId, from, to, limit, offset }) as unknown[];
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ reports: rows.slice(0, limit), hasMore: rows.length > limit, limit, offset });
  });
  app.get('/api/reports/:id', auth, (req, res) => {
    const report = reportRow(String(req.params.id));
    if (!report) { res.status(404).json({ error: 'التقرير غير موجود.' }); return; }
    if (res.locals.user.role !== 'admin' && report.userId !== res.locals.user.id) { res.status(403).json({ error: 'يمكنك عرض تقاريرك فقط.' }); return; }
    res.json({ report });
  });
  app.patch('/api/reports/:id', adminOnly, (req, res) => {
    const parsed = z.object({ status: z.literal('reviewed') }).strict().safeParse(req.body);
    const report = reportRow(String(req.params.id));
    if (!parsed.success || !report) { res.status(400).json({ error: 'بيانات التحديث غير صحيحة.' }); return; }
    let changed = false;
    store.transaction(() => {
      changed = Number(store.run("UPDATE reports SET status='reviewed', reviewed_at=? WHERE id=? AND status<>'reviewed'", Date.now(), report.id).changes) > 0;
      if (changed) store.audit(res.locals.user.id, 'report.review', { reportId: report.id });
    });
    const saved = reportRow(String(req.params.id));
    if (!saved) { res.status(404).json({ error: 'التقرير غير موجود.' }); return; }
    if (changed) {
      notifyUser(saved.userId, 'تمت مراجعة تقريرك', 'مدير المتابعة راجع تقريرك. افتح التطبيق لمراجعة حالته.', { type: 'report_reviewed', reportId: saved.id });
      // Keep every manager's open report list in sync, not only the page that clicked review.
      io.to('admins').emit('report', saved);
      invalidateKpis(); broadcast();
    }
    res.json({ report: saved });
  });
  /** The same rule as a visit: the author never removes his own submitted report. */
  app.delete('/api/reports/:id', adminOnly, (req, res) => {
    const report = reportRow(String(req.params.id));
    if (!report) { res.status(404).json({ error: 'التقرير غير موجود.' }); return; }
    let deleted = false;
    store.transaction(() => {
      const locked = reportRow(String(report.id));
      if (!locked) return;
      store.run("INSERT OR IGNORE INTO report_deletion_guards(action,id_digest) VALUES ('report.delete',report_id_digest(?))", locked.id);
      store.run('DELETE FROM reports WHERE id=?', locked.id);
      store.audit(res.locals.user.id, 'report.delete', { reportId: locked.id, repId: locked.userId, type: locked.type });
      deleted = true;
    });
    if (!deleted) { res.status(404).json({ error: 'التقرير غير موجود.' }); return; }
    invalidateKpis(); broadcast();
    res.json({ ok: true, report: { id: report.id, userId: report.userId } });
  });

  // ---- Daily engineer reports: one report per day with multiple visit rows ----
  // «التقرير اليومي»: the rep's own account of their day, and the office's review of it.
  mountDailyReports(app, {
    store, config, auth, adminOnly, repOnly, notifyUser,
    emitToAdmins: (event, payload) => { io.to('admins').emit(event, payload as never); },
    refreshCaches: () => { invalidateKpis(); broadcast(); },
    recordError: watch.recordError,
  });

  // ---- Local Agent (بدون API خارجي) ----
  const { router: agentRouter } = createAgentRouter(store, config);
  app.use('/api/agent', auth, agentRouter);

  // A typo under /api is a caller's bug. It used to fall through to the dashboard's SPA handler in
  // index.ts, which answered with HTML and a 200 — a client checking only the status saw success.
  // The `code` makes the failure legible to those clients without parsing Arabic prose.
  app.use('/api', (_req, res) => res.status(404).json({ error: 'المسار غير موجود.', code: 'NOT_FOUND' }));
  app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error.type === 'entity.parse.failed') { res.status(400).json({ error: 'JSON غير صالح.' }); return; }
    if (error.type === 'entity.too.large') { res.status(413).json({ error: 'حجم الطلب أكبر من المسموح.' }); return; }
    /*
     * A malformed percent-encoding in a path segment (`/api/customers/%FF`) makes the router
     * throw a URIError before any handler runs. Express marks it `status = 400`, but this handler
     * only knew about body-parser errors, so a single junk URL answered 500 and printed a stack
     * trace — a client-supplied path was being reported as a server fault. Only a 4xx carried by
     * the error is honoured here; a genuine internal failure still has no numeric status and
     * stays a logged 500.
     */
    const status = Number(error?.status ?? error?.statusCode);
    if (Number.isInteger(status) && status >= 400 && status < 500) {
      if (status === 413) { res.status(413).json({ error: 'حجم الطلب أكبر من المسموح.' }); return; }
      res.status(status).json({ error: 'الطلب غير صالح — راجع العنوان والبيانات.' }); return;
    }
    // The one place a 500 is known to be a server fault rather than a refusal: keep the frames.
    watch.recordError(_req, error, 500);
    console.error(error);
    res.status(500).json({ error: 'حدث خطأ في الخادم. حاول مرة أخرى.' });
  });
  // Any sweep, whoever runs it, evicts what was derived from the rows it may have deleted. The
  // boot sweep and the hourly one used to be the only two callers, and `kpiCache` survived both:
  // a report removed by retention stayed counted in `/api/kpis` for the rest of the cache window.
  // The store calls this from inside `cleanup()`, because tests and operations scripts sweep too.
  store.onSweep = () => { dayStatsCache.clear(); dayDistanceCache.clear(); invalidateKpis(); };
  store.cleanup(config.retentionDays);
  const cleanupTimer = setInterval(() => {
    cleanupFailed = !runCleanup(store, config.retentionDays);
  }, 3600000);
  cleanupTimer.unref();
  /*
   * Compaction on its own, slower timer.
   *
   * The sweep deletes rows but never shrinks the file; without this the database grows by the
   * GPS trails of every day it ever recorded and the free space stays inside it forever. It is
   * not folded into the hourly sweep because `VACUUM` rewrites the whole file under an exclusive
   * lock: hourly, every request would queue behind a full rewrite once an hour. Daily, with the
   * threshold inside `reclaim`, a normal installation rewrites nothing until the emptied pages
   * are actually worth reclaiming.
   */
  const reclaimTimer = setInterval(() => { runReclaim(store, 32 * 1024 * 1024); }, 86400000);
  reclaimTimer.unref();
  async function close() {
    closing = true;
    clearInterval(cleanupTimer);
    clearInterval(reclaimTimer);
    if (broadcastTimer) clearTimeout(broadcastTimer);
    await new Promise<void>(resolve => io.close(() => resolve()));
    if (httpServer.listening) await new Promise<void>(resolve => httpServer.close(() => resolve()));
    store.close();
  }
  return { app, httpServer, io, store, config, close, overview, incidents, watch };
}
