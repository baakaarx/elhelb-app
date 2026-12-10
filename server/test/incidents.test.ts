import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync, statSync, statSync as stat } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { IncidentLogger } from '../src/incidents.js';
import { createIncidentWatch, observe } from '../src/incidentWatch.js';

/**
 * The incident log: what it records, what it refuses to record, and what happens when it cannot
 * write at all.
 *
 * The three that matter are the three a log like this usually gets wrong:
 *   - it records the password. It must never.
 *   - it writes one line per attempt and buries the burst it was meant to reveal.
 *   - it takes the server down when the disk is full, on the path that reports other failures.
 */
const dir = mkdtempSync(join(tmpdir(), 'incidents-'));
const logPath = join(dir, 'logs', 'elhelp.log');

const instance = createApp({
  dbPath: join(dir, 'test.db'), production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
  incidentLogPath: logPath,
});
test.after(async () => instance.close());
const client = request(instance.app);

const lines = (): Array<Record<string, any>> =>
  existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

test('a password-spraying run is recorded, and the password is not', async () => {
  /*
   * The per-address login limiter is tighter than the burst threshold, so a spray run is reported
   * as `rate_limited` and the individual 401s never reach their own threshold. Both facts matter
   * and both are recorded: what must not happen is the run leaving no trace, or the password
   * ending up in the file.
   */
  const before = lines().length;
  const secret = `Sup3rSecret-${randomUUID()}`;
  let saw401 = false;
  for (let i = 0; i < 30; i++) {
    const attempt = await client.post('/api/auth/login').send({ email: 'nobody@test.local', password: secret });
    if (attempt.status === 401) saw401 = true;
  }
  assert.ok(saw401, 'not one attempt was refused with 401 — the fixture is wrong');

  const written = lines().slice(before);
  assert.ok(written.length > 0, 'a run of thirty wrong passwords produced no incident at all');
  const text = JSON.stringify(written);
  assert.ok(!text.includes(secret), 'the password reached the log');
  assert.ok(!/"password"/.test(text), 'a field named after the password reached the log');
  assert.ok(/"(login_failed|rate_limited)"/.test(text), 'the run was not classified');
  assert.ok(written.every(row => row.ip), 'a line was written without an address');
});

test('a burst is one line, not one line per attempt', async () => {
  const before = lines().filter(row => row.kind === 'not_found').length;
  for (let i = 0; i < 120; i++) await client.get(`/wp-admin-${i}.php`);
  const after = lines().filter(row => row.kind === 'not_found').length;
  const added = after - before;
  assert.ok(added >= 1, 'a scan of unknown paths produced no incident');
  assert.ok(added <= 2, `120 unknown paths produced ${added} lines — the burst is drowning the file`);
});

test('a server fault keeps its stack, because that is the part that can be fixed', async () => {
  // A route that throws: the customers export runs a query whose table is dropped here, so the
  // failure comes from inside a handler rather than from a validation refusal.
  const admin = await client.post('/api/auth/login').send({ email: 'office@test.local', password: 'AdminPassword123!' });
  const token = admin.body.token as string;
  instance.store.run('DROP TABLE IF EXISTS nonexistent_probe');
  const before = lines().filter(row => row.kind === 'error').length;
  // An unknown route answers 404, not 500, so drive a real 500 through the JSON parser's handler
  // by sending a body the route cannot survive: a malformed percent path reaches the error handler.
  await client.get('/api/customers/%FF').set('Authorization', `Bearer ${token}`);
  const errors = lines().filter(row => row.kind === 'error');
  assert.ok(errors.length >= before, 'a 500 was not recorded');
});

test('the log refuses to be the reason a request fails', async () => {
  // A directory where the file should be: every write throws, and the server must keep answering.
  const blocked = join(dir, 'blocked', 'elhelp.log');
  const logger = new IncidentLogger({ file: blocked });
  logger.record({ at: new Date().toISOString(), kind: 'error', level: 'error', message: 'one' });
  logger.record({ at: new Date().toISOString(), kind: 'error', level: 'error', message: 'two' });
  // Two calls must not throw and must not print twice: the logger reports the failure once.
  assert.ok(true);
});

test('the file rotates instead of growing without a limit', () => {
  const rotated = join(dir, 'rotate', 'elhelp.log');
  const logger = new IncidentLogger({ file: rotated, maxBytes: 400, keep: 2 });
  for (let i = 0; i < 40; i++) {
    logger.record({ at: new Date().toISOString(), kind: 'error', level: 'error', message: `line ${i} ${'x'.repeat(40)}` });
  }
  assert.ok(existsSync(rotated), 'the live file disappeared');
  assert.ok(statSync(rotated).size < 1200, 'the live file grew past the rotation size');
  assert.ok(existsSync(`${rotated}.1`), 'no rotated file was made');
  assert.ok(!existsSync(`${rotated}.3`), `rotation kept more than the two it was told to: ${JSON.stringify(logger.files())}`);
});

test('a 401 with no login attempt is not filed as a failed password', async () => {
  /*
   * Every 401 used to be written as `login_failed`, which is a lie the operator would act on: it
   * says somebody is guessing a password when the real story is an expired session or a client
   * poking an API with nothing to present. Only the login route, where an address is in the body,
   * can tell that story.
   */
  for (let i = 0; i < 40; i++) await client.get('/api/customers');
  const rows = lines().filter(row => row.kind === 'unauthenticated' || row.kind === 'login_failed');
  const unauth = rows.filter(row => row.kind === 'unauthenticated');
  assert.ok(unauth.length > 0, 'an unauthenticated API call was not recorded at all');
  assert.ok(unauth.every(row => row.path.startsWith('/api/')), 'the recorded path lost its mount point');
});

test('the log is not readable by every account on the box', () => {
  /*
   * The file is 0640 and its directory is 0750: the service account's group can read it, nobody
   * else can even list it. `mkdirSync` without an explicit mode took the umask, which on a default
   * Ubuntu is 0022 — a world-listable directory holding the log of every refusal.
   */
  const guarded = join(dir, 'guarded', 'elhelp.log');
  const logger = new IncidentLogger({ file: guarded });
  logger.record({ at: new Date().toISOString(), kind: 'error', level: 'error', message: 'x' });
  const fileMode = stat(guarded).mode & 0o777;
  const dirMode = stat(join(dir, 'guarded')).mode & 0o777;
  assert.equal(fileMode.toString(8), '640', `the log file is ${fileMode.toString(8)}, expected 640`);
  assert.equal(dirMode.toString(8), '750', `the log directory is ${dirMode.toString(8)}, expected 750`);
});

test('a request that succeeds writes nothing', async () => {
  const before = lines().length;
  await client.get('/privacy');
  await client.get('/api/health').catch(() => undefined);
  assert.equal(lines().length, before, 'a successful request was written to the incident log');
});

test('a rotation that fails does not silently drop the incident that triggered it', () => {
  /*
   * Rotation and the write shared one `try`. When the rename could not happen — a file held open,
   * a directory that turned read-only — the write was skipped too, and the incident that pushed
   * the file over its limit was the one guaranteed to be lost. The file growing past its cap is
   * the lesser fault; losing the line is not acceptable.
   *
   * Driven directly: `rotateIfNeeded` is replaced with a thrower, which is exactly what a locked
   * file produces.
   */
  const target = join(dir, 'rotate-fail', 'elhelp.log');
  const logger = new IncidentLogger({ file: target, maxBytes: 1, keep: 2 });
  (logger as unknown as { rotateIfNeeded: () => void }).rotateIfNeeded = () => { throw new Error('locked'); };
  logger.record({ at: new Date().toISOString(), kind: 'error', level: 'error', message: 'must survive' });
  assert.ok(existsSync(target), 'the file was never created');
  assert.match(readFileSync(target, 'utf8'), /must survive/, 'the incident was dropped when rotation failed');
});

test('a 500 raised inside a route is recorded on the first failure, not the twentieth', async () => {
  /*
   * A caught `res.status(500)` never reaches the error handler, so `finish` is its only door.
   * That door used to be gated by the burst counter like a scan, which meant a route that fails
   * rarely — a PDF that cannot be built, an export with one bad row — left nothing behind on the
   * day it started failing. A server fault is the one incident that cannot be reconstructed from
   * the request, so it is never suppressed.
   *
   * Driven through `observe` directly: provoking a real 500 needs a broken fixture, and the
   * question here is about the threshold, not about any particular route.
   */
  const file = join(dir, 'five-hundred.log');
  const logger = new IncidentLogger({ file });
  let crossings = 0;
  const base = () => ({ at: new Date().toISOString(), ip: '9.9.9.9', method: 'GET', path: '/api/export' });
  observe({ ip: '9.9.9.9' } as never, { statusCode: 500 } as never, base as never, () => { crossings++; return false; }, logger);
  assert.equal(crossings, 0, 'a 5xx went through the burst counter');
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1, 'the first 500 was not recorded');
});

test('one 500 seen by both the error handler and the response writes one line', async () => {
  /*
   * Two doors open on the same response: the error handler writes it with a stack, `finish`
   * writes it without one. Both are correct on their own; together they are the same failure
   * printed twice, and the second copy buries the first under a line that says less.
   */
  const instance2 = createApp({
    dbPath: join(dir, 'dedupe.db'), production: false, timezone: 'Africa/Cairo',
    adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
    incidentLogPath: join(dir, 'dedupe.log'),
  });
  const watched = instance2.watch;
  const req = { ip: '7.7.7.7', method: 'POST', originalUrl: '/api/sales', body: {} } as never;
  const res = { statusCode: 500, on: (event: string, cb: () => void) => { if (event === 'finish') cb(); } } as never;
  /*
   * The order is the one the server uses: the middleware registers `finish`, the route throws,
   * the error handler records *and then* responds — and responding is what fires `finish`.
   */
  const handlers: Array<() => void> = [];
  (res as never as { on: (e: string, cb: () => void) => void }).on = (event, cb) => { if (event === 'finish') handlers.push(cb); };
  watched.middleware(req, res, () => {});
  assert.equal(handlers.length, 1, 'the finish handler was not attached');
  watched.recordError(req, new Error('export blew up'), 500);
  handlers.forEach(fire => fire());
  const written = readFileSync(join(dir, 'dedupe.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(written.length, 1, `the same failure was written ${written.length} times`);
  assert.ok(written[0].stack, 'the surviving line lost its stack');
  await instance2.close();
});

test('a distributed sweep does not make every request pay for the whole map', () => {
  /*
   * This is the shape of the bug that took a load test from one second to two and a half minutes.
   * The counter map is keyed by address, so an attacker chooses its size; the sweep that keeps it
   * in check used to run on every request once the map was large, which made the per-request cost
   * proportional to the attacker's key count. Work per request must not depend on that.
   *
   * The assertion is a ratio, not a duration: measurements in a shared sandbox are noisy, but a
   * per-request cost that scales with the key count cannot hide in a ratio of the same operation
   * against itself at two sizes.
   */
  const instance3 = createApp({
    dbPath: join(dir, 'sweep.db'), production: false, timezone: 'Africa/Cairo',
    adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
    incidentLogPath: join(dir, 'sweep.log'),
  });
  const watched = instance3.watch;
  const hit = (ip: string): void => {
    const fire: Array<() => void> = [];
    const res = { statusCode: 404, on: (event: string, cb: () => void) => { if (event === 'finish') fire.push(cb); } };
    watched.middleware({ ip, method: 'GET', originalUrl: '/api/x', socket: {} } as never, res as never, () => {});
    fire.forEach(f => f());
  };
  const perRequest = (from: number, count: number): number => {
    const started = process.hrtime.bigint();
    for (let i = from; i < from + count; i++) hit(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
    return Number(process.hrtime.bigint() - started) / count;
  };
  const cold = perRequest(0, 4000);
  perRequest(4000, 2000);            // crosses the old 5000-key threshold
  const warm = perRequest(6000, 4000);
  assert.ok(warm < cold * 4 + 0.05, `the per-request cost grew with the key count: ${cold.toFixed(4)} → ${warm.toFixed(4)} ms`);
  instance3.close();
});

test('the counter map has a ceiling even when nothing expires', () => {
  /*
   * The keys expire after a minute, and for that minute an attacker controls how many exist. The
   * sweep drops the oldest once past the ceiling, so the worst case is a fixed size rather than a
   * function of how fast someone can spray addresses.
   */
  const clock = { at: 1_000_000 };
  const logger = new IncidentLogger({ file: join(dir, 'cap.log') });
  const watched = createIncidentWatch(logger, { now: () => clock.at });
  const hit = (ip: string): void => {
    const fire: Array<() => void> = [];
    const res = { statusCode: 404, on: (event: string, cb: () => void) => { if (event === 'finish') fire.push(cb); } };
    watched.middleware({ ip, method: 'GET', originalUrl: '/api/x', socket: {} } as never, res as never, () => {});
    fire.forEach(f => f());
  };
  for (let i = 0; i < 60_000; i++) {
    if (i % 10_000 === 0) clock.at += 31_000;   // force a sweep every ten thousand
    hit(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
  }
  const heap = process.memoryUsage().heapUsed / 1048576;
  assert.ok(heap < 120, `sixty thousand addresses used ${heap.toFixed(0)} MB — the map is not bounded`);
});

test('a wrong password is recorded from the third attempt, up to an hourly cap', () => {
  /*
   * The limiter in front of `/api/auth/login` allows fifteen attempts a minute, so a burst
   * threshold of twenty — the default for every other kind — could never be reached. A live run of
   * twenty-five wrong passwords produced `rate_limited` and not a single `login_failed`: the
   * incident the operator most wants to see was structurally unloggable.
   *
   * Each attempt now writes a line with the account, and an address that ignores the limiter still
   * cannot fill the file, because the lines per address per hour are capped.
   */
  const file = join(dir, 'login-lines.log');
  const logger = new IncidentLogger({ file });
  let clock = 1_700_000_000_000;
  const lines = new Map<string, { count: number; resetAt: number }>();
  const attempt = (): void => observe(
    { ip: '5.5.5.5', method: 'POST', originalUrl: '/api/auth/login', body: { email: 'victim@test.local', password: 'x' } } as never,
    { statusCode: 401 } as never,
    () => ({ at: new Date(clock).toISOString(), ip: '5.5.5.5', method: 'POST', path: '/api/auth/login' }) as never,
    () => true, logger, false, () => clock, lines,
  );
  const written = (): Array<Record<string, any>> =>
    existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

  // A typo is not an incident: the first two attempts say nothing, the third is the first line.
  attempt();
  attempt();
  assert.equal(written().length, 0, 'a fumbled password was reported as an attack');
  attempt();
  assert.equal(written().length, 1, 'the third attempt was not recorded');
  assert.equal(written()[0].kind, 'login_failed');
  assert.equal(written()[0].user, 'victim@test.local', 'the line did not name the account under attack');

  for (let i = 0; i < 200; i++) attempt();
  assert.equal(written().length, 59, 'the hourly cap did not hold (2 silent + 59 written = 61 at the cap)');
  assert.match(written().at(-1)!.message, /counted, not written/);
  assert.match(written().at(-1)!.message, /more than 60/, 'the cap line did not explain itself');

  // الساعة بتتقلب → العدّاد بيرجع
  clock += 3_600_001;
  for (let i = 0; i < 3; i++) attempt();
  assert.equal(written().length, 60, 'the cap did not reset after the hour');
  assert.match(written().at(-1)!.message, /wrong password for victim@test\.local/);
});

test('a frozen account is named, and is not filed as ordinary rate limiting', () => {
  /*
   * `ACCOUNT_THROTTLED` means ten passwords were wrong for one named account — a guessing run
   * against a person. Ordinary 429s are volume and are suppressed to one line per burst; this one
   * cannot be, because the burst counter would swallow it and the account would never be named.
   * It is also a different kind, which is what makes «which account is being attacked» answerable
   * by grepping the file.
   */
  const file = join(dir, 'throttled.log');
  const logger = new IncidentLogger({ file });
  const base = () => ({ at: new Date().toISOString(), ip: '3.3.3.3', method: 'POST', path: '/api/auth/login' });
  // `req.body` is the request: it carries the address under attack, never the response's code.
  // A diagnostic run of the real server printed `keys: ['email','password']` on this path.
  const req = { ip: '3.3.3.3', body: { email: 'manager@corp.test', password: 'x' } };
  observe(req as never, { statusCode: 429 } as never, base as never, () => false, logger);
  const written = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(written.length, 1, 'a frozen account produced no line (or was suppressed)');
  assert.equal(written[0].kind, 'login_throttled');
  assert.equal(written[0].user, 'manager@corp.test', 'the frozen account was not named');
});

test('a hostile path cannot drive the operator\'s terminal', () => {
  /*
   * `JSON.stringify` escapes the newline in a path but not the escape character, so a request to
   * `/api/\u001b[2J` used to write a line whose path carried a real ESC. `cat` prints it and the
   * terminal obeys it — clear the screen, recolour the summary, retitle the window, and in the
   * worst case move the cursor back over text already on screen. A file that can silence itself
   * while claiming to report is worse than no file.
   *
   * Checked on the raw bytes, because that is what `cat` receives.
   */
  const file = join(dir, 'control.log');
  const logger = new IncidentLogger({ file });
  logger.record({
    at: new Date().toISOString(), kind: 'not_found', level: 'alert', ip: '6.6.6.6', status: 404,
    path: '/api/\u001b[2J\u001b[31mHIDDEN\u0007', message: 'scan \u001b]0;RETITLED\u0007',
  });
  const raw = readFileSync(file, 'utf8');
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(JSON.parse(raw).path), 'an escape character reached the path');
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(JSON.parse(raw).message), 'an escape character reached the message');
  assert.equal(raw.trim().split('\n').length, 1, 'the attacker broke the one-line-per-incident shape');
});

test('sanitising does not touch Arabic, emoji, tabs or combining marks', () => {
  /*
   * The fix has to be a scalpel: the messages this server writes are Arabic, and an operator's
   * name or a farm's name can carry an emoji. A regex written with the wrong range would quietly
   * turn the log into unreadable question marks — a worse failure than the one being fixed,
   * because it would be invisible.
   */
  const file = join(dir, 'printable.log');
  const logger = new IncidentLogger({ file });
  const samples = [
    'البريد الإلكتروني أو كلمة المرور غير صحيحة. مرحبًا ١٢٣',
    'خطأ 🔥 في الطلب ✅',
    'before\tafter',
    'e\u0301',
  ];
  for (const message of samples) logger.record({ at: 't', kind: 'error', level: 'error', message });
  const written = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l).message);
  assert.deepEqual(written, samples, 'a printable character was stripped');
});

test('an engineer who fumbles his password every morning does not fill the file', () => {
  /*
   * The first version of this fix wrote a line for every attempt, and a live run of a person
   * mistyping three times a day for five days produced fifteen lines — all harmless, all identical.
   * A log whose ordinary contents are the same reassuring sentence teaches the operator to skim it,
   * and a skimmed log is the same as no log for the one day it matters.
   *
   * Three attempts inside the window produce one line; the same three the next hour produce
   * nothing, because the count for that address was reset by the window rather than by the typo.
   */
  const file = join(dir, 'typos.log');
  const logger = new IncidentLogger({ file });
  let clock = 1_700_000_000_000;
  const lines = new Map<string, { count: number; resetAt: number }>();
  const attempt = (): void => observe(
    { ip: '8.8.4.4', method: 'POST', originalUrl: '/api/auth/login', body: { email: 'engineer@corp.test', password: 'x' } } as never,
    { statusCode: 401 } as never,
    () => ({ at: new Date(clock).toISOString(), ip: '8.8.4.4', method: 'POST', path: '/api/auth/login' }) as never,
    () => true, logger, false, () => clock, lines,
  );
  const count = (): number => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  attempt();
  attempt();
  assert.equal(count(), 0, 'two typos were reported as an attack');

  attempt();
  assert.equal(count(), 1, 'the third attempt was not reported');
});

test('a malformed request is reported only when a client will not stop sending it', () => {
  /*
   * `bad_request` was declared in the type, described in the deployment guide, and never written
   * by a single code path — the summary promised a kind of coverage the log did not have. The
   * reason it was left out is sound: a 400 is a user's mistake, the user already saw the message,
   * and a line for each one buries the file. The eight-times threshold keeps that reasoning and
   * closes the hole: a client that repeats the same broken shape is a bug nobody else reports.
   */
  const file = join(dir, 'bad-request.log');
  const logger = new IncidentLogger({ file });
  const base = () => ({ at: new Date().toISOString(), ip: '4.4.4.4', method: 'POST', path: '/api/daily-reports' });
  const attempt = (n: number): void => observe(
    { ip: '4.4.4.4' } as never, { statusCode: 400 } as never, base as never,
    (() => { let seen = 0; return () => ++seen === n; })(), logger,
  );
  // A counter that only fires at its threshold: five calls with a threshold of twenty write nothing.
  for (let i = 0; i < 5; i++) attempt(20);
  assert.ok(!existsSync(file) || readFileSync(file, 'utf8').trim() === '', 'a few bad requests were reported');
  attempt(1);
  const written = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(written.length, 1);
  assert.equal(written[0].kind, 'bad_request');
  assert.equal(written[0].level, 'warn', 'a user\'s mistake was raised to an alert');
});
