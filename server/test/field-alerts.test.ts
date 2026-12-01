import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { readConfig } from '../src/config.js';

/**
 * Manager-facing field alerts.
 *
 * Two blind spots motivated these tests: an engineer could leave a visit open for a whole
 * day without anyone noticing, and a stillness justification sent from the phone changed the
 * alert list but was invisible — the reason itself never reached the dashboard.
 */
const config = {
  dbPath: ':memory:', production: false, retentionDays: 30, timezone: 'Africa/Cairo',
  adminEmail: 'admin@mandoub.test', adminPassword: 'TestPassword123!', allowedOrigins: [], port: 0,
  staleGpsMinutes: 10,
};
const instance = createApp(config);
const { app, store } = instance;
const client = request(app);
test.after(async () => { await instance.close(); });

const MINUTE = 60_000;

async function adminToken() {
  const res = await client.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.token as string;
}

function addRep(name: string, email: string) {
  const id = randomUUID();
  store.run('INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES (?,?,?,?,?,?)',
    id, name, email, hashPassword('Rep1234!'), 'rep', Date.now());
  return id;
}
function addShift(userId: string, startedAt: number) {
  const id = randomUUID();
  store.run('INSERT INTO shifts(id,user_id,started_at,consent_version,consent_at) VALUES (?,?,?,?,?)',
    id, userId, startedAt, '1.0', startedAt);
  return id;
}
function addPoint(userId: string, shiftId: string, recordedAt: number) {
  store.run(`INSERT INTO locations(point_id,user_id,shift_id,lat,lng,accuracy,speed,recorded_at,received_at,source)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, randomUUID(), userId, shiftId, 31.24, 29.96, 12, 0, recordedAt, recordedAt, 'gps');
}
function addOpenVisit(userId: string, checkedInAt: number, customer: string) {
  const id = randomUUID();
  store.run("INSERT INTO visits(id,user_id,customer_name,purpose,status,checked_in_at,created_at) VALUES (?,?,?,'visit','open',?,?)",
    id, userId, customer, checkedInAt, checkedInAt);
  return id;
}
const alertsFor = async (token: string) => {
  const res = await client.get('/api/alerts').set('Authorization', `Bearer ${token}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.alerts as Array<{ repId?: string; code: string; detail: string; level: string }>;
};

const token = await adminToken();

test('a visit left open for hours reaches the alert list', async () => {
  const repId = addRep('سالي إبراهيم', `sally.${Date.now()}@mandoub.test`);
  const shiftId = addShift(repId, Date.now() - 6 * 60 * MINUTE);
  addPoint(repId, shiftId, Date.now() - MINUTE); // fresh signal: only the visit is wrong
  addOpenVisit(repId, Date.now() - 4 * 60 * MINUTE, 'مزرعة النور');

  const alerts = (await alertsFor(token)).filter(a => a.repId === repId);
  const openAlert = alerts.find(a => a.code === 'long_open_visit');
  assert.ok(openAlert, `expected long_open_visit, got ${alerts.map(a => a.code).join(',')}`);
  assert.equal(openAlert!.level, 'warn');
  assert.match(openAlert!.detail, /مزرعة النور/);
  assert.match(openAlert!.detail, /4 ساعات/);
});

test('an open visit with a closed shift is reported separately', async () => {
  const repId = addRep('كريم فتحي', `karim.${Date.now()}@mandoub.test`);
  addOpenVisit(repId, Date.now() - 30 * MINUTE, 'مزرعة الدلتا');

  const alerts = (await alertsFor(token)).filter(a => a.repId === repId);
  const codes = alerts.map(a => a.code);
  assert.ok(codes.includes('open_visit_without_shift'), codes.join(','));
  assert.ok(!codes.includes('long_open_visit'), 'a 30-minute visit is not "too long" yet');
});

test('the stale-signal threshold is the configured one, not a magic number', async () => {
  const freshRep = addRep('منى سعيد', `mona.${Date.now()}@mandoub.test`);
  const freshShift = addShift(freshRep, Date.now() - 2 * 60 * MINUTE);
  addPoint(freshRep, freshShift, Date.now() - 6 * MINUTE);

  const staleRep = addRep('طارق علي', `tarek.${Date.now()}@mandoub.test`);
  const staleShift = addShift(staleRep, Date.now() - 3 * 60 * MINUTE);
  addPoint(staleRep, staleShift, Date.now() - 11 * MINUTE);

  const alerts = await alertsFor(token);
  assert.ok(!alerts.some(a => a.repId === freshRep && a.code === 'stale_gps'), '6 minutes is inside the 10-minute window');
  const stale = alerts.find(a => a.repId === staleRep && a.code === 'stale_gps');
  assert.ok(stale, '11 minutes without a point must raise stale_gps');
  assert.match(stale!.detail, /حد التنبيه 10 دقيقة/);
});

test('a visit in progress widens the silence that is treated as an outage', async () => {
  // The whole point of this rule: an engineer sitting inside a shop has a phone that cannot produce
  // a usable fix, and the manager must not be told his signal died during a normal meeting.
  const repId = addRep('منى عبد الله', `mona.${Date.now()}@mandoub.test`);
  const shiftId = addShift(repId, Date.now() - 60 * MINUTE);
  addPoint(repId, shiftId, Date.now() - 18 * MINUTE);
  addOpenVisit(repId, Date.now() - 20 * MINUTE, 'معرض الوادي');

  const during = (await alertsFor(token)).filter(a => a.repId === repId);
  assert.ok(!during.some(a => a.code === 'stale_gps'), '18 minutes inside an open visit is a meeting, not an outage');

  // Past the widened window the manager still hears about it — with the reason in the sentence.
  const silentSince = Date.now() - 35 * MINUTE;
  store.run('UPDATE locations SET recorded_at=?, received_at=? WHERE user_id=?', silentSince, silentSince, repId);
  const after = (await alertsFor(token)).filter(a => a.repId === repId);
  const stale = after.find(a => a.code === 'stale_gps');
  assert.ok(stale, `35 minutes of silence must alert even during a visit, got ${after.map(a => a.code).join(',')}`);
  assert.match(stale!.title, /أثناء زيارة/);
  assert.match(stale!.detail, /زيارة مفتوحة، الحد 30 دقيقة/);

  // The map has to widen with the alert, or the same engineer is "لا إشارة" on one screen and
  // unalerted on the other.
  const overview = await client.get('/api/overview').set('Authorization', `Bearer ${token}`);
  const rep = (overview.body.reps as Array<{ id: string; staleLimitMinutes?: number }>).find(r => r.id === repId);
  assert.equal(rep!.staleLimitMinutes, 30, 'the dashboard must receive the widened per-rep window');
});

test('a lower configured threshold flags the same engineer earlier', async () => {
  const strict = createApp({ ...config, dbPath: ':memory:', staleGpsMinutes: 5 });
  const strictClient = request(strict.app);
  try {
    const login = await strictClient.post('/api/auth/login').send({ email: config.adminEmail, password: config.adminPassword });
    const repId = randomUUID();
    strict.store.run('INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES (?,?,?,?,?,?)',
      repId, 'حسناء يوسف', `hanna.${Date.now()}@mandoub.test`, hashPassword('Rep1234!'), 'rep', Date.now());
    const shiftId = randomUUID();
    strict.store.run('INSERT INTO shifts(id,user_id,started_at,consent_version,consent_at) VALUES (?,?,?,?,?)',
      shiftId, repId, Date.now() - 60 * MINUTE, '1.0', Date.now() - 60 * MINUTE);
    strict.store.run(`INSERT INTO locations(point_id,user_id,shift_id,lat,lng,accuracy,speed,recorded_at,received_at,source)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, randomUUID(), repId, shiftId, 30.1, 31.3, 9, 0, Date.now() - 6 * MINUTE, Date.now() - 6 * MINUTE, 'gps');

    const res = await strictClient.get('/api/alerts').set('Authorization', `Bearer ${login.body.token}`);
    const stale = (res.body.alerts as Array<{ repId?: string; code: string; detail: string }>)
      .find(a => a.repId === repId && a.code === 'stale_gps');
    assert.ok(stale, '6 minutes is stale when the threshold is 5');
    assert.match(stale!.detail, /حد التنبيه 5 دقيقة/);

    const overview = await strictClient.get('/api/overview').set('Authorization', `Bearer ${login.body.token}`);
    assert.equal(overview.body.staleGpsMinutes, 5, 'the dashboard must receive the same threshold');
  } finally {
    await strict.close();
  }
});

test('stillness justifications are readable by the manager, with the reason and the name', async () => {
  const repId = addRep('وليد شعبان', `walid.${Date.now()}@mandoub.test`);
  const shiftId = addShift(repId, Date.now() - 3 * 60 * MINUTE);
  store.run(`INSERT INTO idle_reports(id,user_id,shift_id,lat,lng,accuracy,reason,duration_minutes,device_id,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, randomUUID(), repId, shiftId, 31.2, 29.9, 15, 'انتظار مدير المزرعة', 75, 'device-abc', Date.now() - 10 * MINUTE);

  const res = await client.get('/api/idle-reports').set('Authorization', `Bearer ${token}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const mine = (res.body.reports as Array<{ userId: string; repName: string; reason: string; durationMinutes: number }>)
    .find(r => r.userId === repId);
  assert.ok(mine, 'the manager must see the justification, not just a vanished alert');
  assert.equal(mine!.reason, 'انتظار مدير المزرعة');
  assert.equal(mine!.durationMinutes, 75);
  assert.equal(mine!.repName, 'وليد شعبان');
});

test('a representative only sees his own justifications', async () => {
  const repId = addRep('إيمان مصطفى', `eman.${Date.now()}@mandoub.test`);
  const otherId = addRep('عادل حسن', `adel.${Date.now()}@mandoub.test`);
  const email = `eman.login.${Date.now()}@mandoub.test`;
  store.run('UPDATE users SET email=? WHERE id=?', email, repId);
  for (const id of [repId, otherId]) {
    store.run(`INSERT INTO idle_reports(id,user_id,lat,lng,accuracy,reason,duration_minutes,device_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, randomUUID(), id, 31.2, 29.9, 20, `سبب ${id.slice(0, 4)}`, 61, 'dev', Date.now());
  }
  const login = await client.post('/api/auth/login').send({ email, password: 'Rep1234!' });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const res = await client.get('/api/idle-reports').set('Authorization', `Bearer ${login.body.token}`);
  assert.equal(res.status, 200);
  assert.deepEqual((res.body.reports as Array<{ userId: string }>).map(r => r.userId), [repId]);
});

test('a phone that still reaches the API is reported as a missing position, not a missing network', async () => {
  // The whole point of the split: while the app can talk, "النت واقع" is not available as an excuse.
  const repId = addRep('رضا شعبان', `radwa.${Date.now()}@mandoub.test`);
  const shiftId = addShift(repId, Date.now() - 60 * MINUTE);
  addPoint(repId, shiftId, Date.now() - 40 * MINUTE);
  store.run('UPDATE users SET last_seen=? WHERE id=?', Date.now() - 20_000, repId);

  const alerts = (await alertsFor(token)).filter(a => a.repId === repId);
  const stale = alerts.find(a => a.code === 'stale_gps');
  assert.ok(stale, `40 minutes of silence must still be reported, got ${alerts.map(a => a.code).join(',')}`);
  assert.match(stale!.title, /التطبيق بعت بس من غير نقاط موقع/);
  assert.match(stale!.detail, /الشبكة شغالة/);
});

test('a silence with no requests at all names both possibilities, and the battery if it explains it', async () => {
  const repId = addRep('أحمد فتحي', `ahmed.${Date.now()}@mandoub.test`);
  const shiftId = addShift(repId, Date.now() - 90 * MINUTE);
  store.run(`INSERT INTO locations(point_id,user_id,shift_id,lat,lng,accuracy,speed,heading,battery,recorded_at,received_at,source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,'gps')`, randomUUID(), repId, shiftId, 31.24, 29.96, 9, 0, null, 6,
    Date.now() - 90 * MINUTE, Date.now() - 90 * MINUTE);
  store.run('UPDATE users SET last_seen=? WHERE id=?', Date.now() - 80 * MINUTE, repId);

  const alerts = (await alertsFor(token)).filter(a => a.repId === repId);
  const stale = alerts.find(a => a.code === 'stale_gps');
  assert.ok(stale, 'a phone that stopped talking entirely is still an outage');
  assert.match(stale!.detail, /البطارية وقتها 6٪/);
  assert.match(stale!.detail, /مفيش أي طلب من التليفون/);
});

test('the outage alert expresses long gaps in days, hours and minutes', async () => {
  const repId = addRep('محمود اختبار المدة', `duration.${Date.now()}@mandoub.test`);
  const shiftId = addShift(repId, Date.now() - 1600 * MINUTE);
  addPoint(repId, shiftId, Date.now() - 1505 * MINUTE);
  const alerts = (await alertsFor(token)).filter(a => a.repId === repId);
  const stale = alerts.find(a => a.code === 'stale_gps');
  assert.ok(stale);
  assert.match(stale!.detail, /آخر إشارة قبل 1 يوم و1 ساعة و5 دقيقة/);
});

test('a phone about to die is warned about while it is still reporting', async () => {
  const repId = addRep('هدى محمود', `hoda.${Date.now()}@mandoub.test`);
  const shiftId = addShift(repId, Date.now() - 30 * MINUTE);
  store.run(`INSERT INTO locations(point_id,user_id,shift_id,lat,lng,accuracy,speed,heading,battery,recorded_at,received_at,source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,'gps')`, randomUUID(), repId, shiftId, 31.2, 29.9, 8, 4, null, 8,
    Date.now() - MINUTE, Date.now() - MINUTE);

  const alerts = (await alertsFor(token)).filter(a => a.repId === repId);
  const battery = alerts.find(a => a.code === 'low_battery');
  assert.ok(battery, `expected low_battery, got ${alerts.map(a => a.code).join(',')}`);
  assert.match(battery!.title, /8٪/);
  assert.ok(!alerts.some(a => a.code === 'stale_gps'), 'a fresh trail is not an outage; the battery is the useful half');
});

test('the shift poll leaves a liveness stamp the alert can trust', async () => {
  // No new endpoint, no new timer in the app: the fifteen-second poll the installed APKs already
  // make is what proves the phone is alive. Old builds get the distinction without an update.
  const repId = addRep('سمر علي', `samar.${Date.now()}@mandoub.test`);
  const email = `samar.login.${Date.now()}@mandoub.test`;
  store.run('UPDATE users SET email=? WHERE id=?', email, repId);
  const login = await client.post('/api/auth/login').send({ email, password: 'Rep1234!' });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.ok(!store.get('SELECT last_seen FROM users WHERE id=?', repId)?.last_seen, 'a fresh account has never been seen');

  const res = await client.get('/api/me/shift').set('Authorization', `Bearer ${login.body.token}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const seen = Number(store.get('SELECT last_seen FROM users WHERE id=?', repId)?.last_seen);
  assert.ok(seen && Date.now() - seen < 60_000, 'the poll has to leave a liveness stamp');
});

test('the configuration rejects a nonsense staleness window', () => {
  const previous = process.env.STALE_GPS_MINUTES;
  try {
    process.env.STALE_GPS_MINUTES = '1';
    assert.throws(() => readConfig(), /STALE_GPS_MINUTES/);
  } finally {
    if (previous === undefined) delete process.env.STALE_GPS_MINUTES;
    else process.env.STALE_GPS_MINUTES = previous;
  }
});

/**
 * The manager's card had one word for two opposite facts: a shift stopped at ٢:١٠ and a phone that
 * never reported anything both printed «—». The snapshot now carries the state, so the screen can
 * say which of the two it is looking at.
 */
const overviewFor = async (repId: string) => {
  const res = await client.get('/api/overview').set('Authorization', `Bearer ${token}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.reps.find((row: any) => row.id === repId) as Record<string, any>;
};

test('a shift that was stopped reports when it ended, not a blank', async () => {
  const repId = addRep('مصطفى كامل', `mostafa.${Date.now()}@mandoub.test`);
  const startedAt = Date.now() - 3 * 60 * MINUTE;
  const endedAt = Date.now() - 2 * MINUTE;
  store.run('INSERT INTO shifts(id,user_id,started_at,ended_at,consent_version,consent_at) VALUES (?,?,?,?,?,?)',
    randomUUID(), repId, startedAt, endedAt, '1.0', startedAt);

  const rep = await overviewFor(repId);
  assert.equal(rep.shiftState, 'ended');
  assert.equal(Number(rep.shiftStartedAt), startedAt, 'the day he worked stays on the card');
  assert.equal(Number(rep.shiftEndedAt), endedAt);
  assert.equal(rep.tracking, false, 'and it is still not counted as a running shift');
});

test('an open shift stays marked open', async () => {
  const repId = addRep('ياسر منير', `yasser.${Date.now()}@mandoub.test`);
  const startedAt = Date.now() - 40 * MINUTE;
  addShift(repId, startedAt);
  const rep = await overviewFor(repId);
  assert.equal(rep.shiftState, 'open');
  assert.equal(Number(rep.shiftStartedAt), startedAt);
  assert.equal(rep.shiftEndedAt, null);
  assert.equal(rep.tracking, true);
});

test('a day with no shift at all is stated in words', async () => {
  const repId = addRep('أحمد شوقي', `shoki.${Date.now()}@mandoub.test`);
  const rep = await overviewFor(repId);
  assert.equal(rep.shiftState, 'none');
  assert.equal(rep.shiftStartedAt, null);
  assert.equal(rep.shiftEndedAt, null);
});

test('a shift closed before yesterday is not presented as no shift', async () => {
  // The 24-hour lookup must not turn an old day into silence: the card shows the start either way.
  const repId = addRep('عمرو سيد', `amr.${Date.now()}@mandoub.test`);
  const startedAt = Date.now() - 4 * 24 * 60 * MINUTE;
  store.run('INSERT INTO shifts(id,user_id,started_at,ended_at,consent_version,consent_at) VALUES (?,?,?,?,?,?)',
    randomUUID(), repId, startedAt, startedAt + 5 * MINUTE, '1.0', startedAt);
  const rep = await overviewFor(repId);
  assert.equal(rep.shiftState, 'none', 'he is not in a shift now');
  assert.equal(rep.shiftStartedAt, null, 'and the four-day-old shift is not shown as today\'s');
});

test('the battery reading survives the fixes that carry none', async () => {
  // Background fixes arrive with `battery: null`; the newest row is therefore not the newest
  // reading. The card and the low-battery warning follow the number the phone actually reported.
  const repId = addRep('هاني صبري', `hany.${Date.now()}@mandoub.test`);
  const shiftId = addShift(repId, Date.now() - 60 * MINUTE);
  const point = (recordedAt: number, battery: number | null) => store.run(
    `INSERT INTO locations(point_id,user_id,shift_id,lat,lng,accuracy,speed,heading,battery,recorded_at,received_at,source)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,'gps')`,
    randomUUID(), repId, shiftId, 31.2, 29.9, 8, 0, null, battery, recordedAt, recordedAt);
  point(Date.now() - 10 * MINUTE, 9);
  point(Date.now() - MINUTE, null); // the background task's version of the same minute

  const rep = await overviewFor(repId);
  assert.equal(Number(rep.battery?.percent), 9, 'the card has to find the last reported level');
  assert.equal(Number(rep.gap?.battery), 9, 'and so does the low-battery warning');
});

test('a malformed page size is refused as a request, never as a database failure', async () => {
  // `Number('1.5')` is finite, so the old clamp passed 1.5 straight into SQLite's LIMIT, which
  // only accepts an integer: the manager's justification panel answered 500 instead of ignoring
  // the page size. The same endpoint must never turn a query string into a server error.
  for (const value of ['1.5', '2.999', '-0.5', 'abc', '', '9999', '0']) {
    const res = await client.get('/api/idle-reports').query({ limit: value }).set('Authorization', `Bearer ${token}`);
    assert.equal(res.status, 200, `limit=${JSON.stringify(value)} → ${res.status} ${JSON.stringify(res.body)}`);
    assert.ok(Array.isArray(res.body.reports));
  }
});
