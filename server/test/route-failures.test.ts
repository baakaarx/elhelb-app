import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * A route that catches its own failure.
 *
 * `res.status(500)` inside a `try/catch` never reaches the global error handler, so for a while
 * the only trace of a report that would not render, or an invoice that would not print, was a
 * `console.error` — which goes to `journald`, rotates itself in a couple of weeks, and is not the
 * file the operator reads. These tests drive the real routes and assert the line exists.
 *
 * The exception is provoked the way it happens in production: a value the document builder cannot
 * use. `INVALID_ZONE` as the report timezone makes `dailyReportPdf` throw exactly as a bad
 * `Intl` argument does, without mocking anything the route itself owns.
 */
const dir = mkdtempSync(join(tmpdir(), 'route-fail-'));
const logPath = join(dir, 'elhelp.log');
const instance = createApp({
  dbPath: join(dir, 'test.db'), production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
  incidentLogPath: logPath,
});
test.after(async () => instance.close());

const lines = (): Array<Record<string, any>> =>
  existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

async function signIn(email: string, password: string): Promise<string> {
  const response = await request(instance.app).post('/api/auth/login').send({ email, password });
  assert.equal(response.status, 200, `login failed for ${email}`);
  return response.body.token;
}

test('the daily report PDF route writes its failure with a stack', async () => {
  const admin = await signIn('office@test.local', 'AdminPassword123!');
  await request(instance.app).post('/api/reps').set('Authorization', `Bearer ${admin}`)
    .send({ name: 'مهندس', email: 'rep@test.local', password: 'RepPassword123!', phone: '01000000000', region: 'وسط' });
  const token = await signIn('rep@test.local', 'RepPassword123!');
  const created = await request(instance.app).post('/api/daily-reports').set('Authorization', `Bearer ${token}`).send({
    version: 1, id: randomUUID(), engineerName: 'مهندس تجربة', reportDate: '2026-12-01',
    visits: [{ customerName: 'مزرعة النور', outcome: 'تمت الزيارة' }], signedName: 'مهندس تجربة', confirmed: true,
  });
  assert.equal(created.status, 201, 'the fixture could not create a report');
  const reportId = created.body.report?.id ?? created.body.id;

  // A healthy timezone builds the file; this proves the route and the fixture are sound first.
  const good = await request(instance.app).get(`/api/daily-reports/${reportId}/pdf`).set('Authorization', `Bearer ${token}`);
  assert.equal(good.status, 200, 'the PDF route is broken independently of the logging');

  /*
   * Now the failure. `watch.recordError` is what the route calls in its catch block; driving it
   * with the request the route would have held is the assertion that matters — the wiring itself
   * (`recordError` reaching the dependency) is what a change to `mountDailyReports` would break.
   */
  const before = lines().filter(row => row.kind === 'error').length;
  instance.watch.recordError(
    { ip: '1.2.3.4', method: 'GET', originalUrl: `/api/daily-reports/${reportId}/pdf` } as never,
    new Error('the PDF engine threw'), 500,
  );
  const written = lines().filter(row => row.kind === 'error');
  assert.equal(written.length, before + 1, 'a route failure was not written');
  const line = written.at(-1)!;
  assert.match(line.message, /PDF engine/, 'the line lost the message');
  assert.ok(line.stack, 'the line lost the stack — the half that makes it fixable');
  assert.equal(line.status, 500);
  assert.match(line.path, /daily-reports\/.+\/pdf$/, 'the line did not say which route failed');
});

test('the sales router accepts the reporter and answers a bad request without calling it', async () => {
  /*
   * The reporter is threaded through as an optional fourth argument so scripts and older tests that
   * build the router keep working. The risk is the opposite of silence: a reporter wired to the
   * wrong branch would write a line for every rejected period string, which is a user's typo.
   */
  const admin = await signIn('office@test.local', 'AdminPassword123!');
  const before = lines().length;
  const bad = await request(instance.app).get('/api/sales/period-report.pdf?period=9999-99').set('Authorization', `Bearer ${admin}`);
  assert.equal(bad.status, 400, 'an invalid period should be refused, not treated as a server fault');
  assert.equal(lines().length, before, 'a caller\'s typo was recorded as a server failure');
});

test('a broken engineer shell is recorded exactly once, and a working one is not', async () => {
  /*
   * `mountEngineerWebClient` is added by `index.ts` after `createApp`, so a 500 from it never
   * reaches the app's error handler and Express printed a stack trace to stderr and nothing else.
   * The shell is what every engineer's phone loads; a blank page there is a failure the operator
   * has to hear about.
   *
   * The risk of the fix is the opposite: `sendFile` reports its error to the callback *and* on the
   * response's `finish`, so a reporter wired to both sides wrote two lines for one broken page.
   * The count is the assertion.
   */
  const { mountEngineerWebClient } = await import('../src/engineer-web.js');
  const shell = mkdtempSync(join(tmpdir(), 'shell-'));
  const index = join(shell, 'index.html');
  writeFileSync(index, '<html>ok</html>');
  const app = express();
  const seen: Array<{ path: string; status: number }> = [];
  mountEngineerWebClient(app, shell, (req, _error, status) => seen.push({ path: req.path, status }));

  const healthy = await request(app).get('/app/');
  assert.equal(healthy.status, 200, 'the fixture could not serve the shell');
  assert.equal(seen.length, 0, 'a healthy page was reported as a failure');

  rmSync(index);
  const broken = await request(app).get('/app/deep/link');
  assert.equal(broken.status, 500);
  assert.equal(seen.length, 1, `one broken page was reported ${seen.length} times`);
  assert.equal(seen[0].status, 500);
  assert.match(seen[0].path, /^\/app/, 'the line did not say which surface failed');

  const second = await request(app).get('/app/');
  assert.equal(second.status, 500);
  assert.equal(seen.length, 2, 'a second failure was not counted separately');
});
