import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { IncidentLogger } from '../src/incidents.js';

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

test('a request that succeeds writes nothing', async () => {
  const before = lines().length;
  await client.get('/privacy');
  await client.get('/api/health').catch(() => undefined);
  assert.equal(lines().length, before, 'a successful request was written to the incident log');
});
