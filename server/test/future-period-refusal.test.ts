import {test} from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import {createApp} from '../src/app.js';
import {localDate} from '../src/geo.js';

/**
 * A requested period that has not started yet is a typo, not a quiet month.
 *
 * Every register used to accept it: `/api/kpis?from=2030-01-01&to=2030-01-05` answered 200 with
 * one row per engineer filled with zeros, `/api/kpis.xlsx` downloaded that as a spreadsheet, and
 * `/api/monthly?month=2030-01` and the sales period report did the same. A fiscal year typed as
 * 2036 instead of 2026 therefore produced a file that looked like a real month with no activity —
 * the office hands a zeroed report to the owner, and nothing anywhere says the date was wrong.
 *
 * The rule is only about the *start* of the requested range: today is still running and stays
 * allowed, and a range that begins in the past and reaches into the future still covers real days.
 */
const app = createApp({dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'future@test.local', adminPassword: 'AdminPassword123!',
  loginAccountLimit: 500, loginRateLimit: {windowMs: 60000, limit: 5000}});
const client = request(app.app);
test.after(async () => app.close());
const auth = {Authorization: `Bearer ${(await client.post('/api/auth/login').send({email: 'future@test.local', password: 'AdminPassword123!'})).body.token}`};
const today = localDate('Africa/Cairo');
const tomorrow = localDate('Africa/Cairo', Date.now() + 86400000);
// Forty days out, so the month and the year are both ahead whatever day the test runs on.
const ahead = localDate('Africa/Cairo', Date.now() + 40 * 86400000);
const nextMonth = ahead.slice(0, 7);
const nextYear = String(Number(today.slice(0, 4)) + 1);

test('a register that starts after today is refused instead of answered with zeros', async () => {
  for (const path of ['/api/kpis', '/api/kpis.csv', '/api/kpis.xlsx', '/api/visits.csv', '/api/visits.xlsx', '/api/idle-reports.csv']) {
    const response = await client.get(`${path}?from=${tomorrow}&to=${tomorrow}`).set(auth);
    assert.equal(response.status, 400, `${path}: ${response.status} ${JSON.stringify(response.body).slice(0, 120)}`);
    assert.equal(response.body.code, 'DATE_FUTURE', `${path} must name the reason`);
  }
  const monthly = await client.get(`/api/monthly?month=${nextMonth}`).set(auth);
  assert.equal(monthly.status, 400, JSON.stringify(monthly.body));
  assert.equal(monthly.body.code, 'DATE_FUTURE');
  for (const path of ['/api/monthly.csv', '/api/monthly.xlsx']) {
    assert.equal((await client.get(`${path}?month=${nextMonth}`).set(auth)).body.code, 'DATE_FUTURE', path);
  }
  for (const format of ['', '.xlsx', '.pdf']) {
    const sales = await client.get(`/api/sales/period-report${format}?period=${nextYear}`).set(auth);
    assert.equal(sales.status, 400, `${format || 'json'}: ${sales.status}`);
  }
});

test('today, the current month, and a range that began in the past are still served', async () => {
  assert.equal((await client.get(`/api/kpis?from=${today}&to=${today}`).set(auth)).status, 200);
  assert.equal((await client.get(`/api/monthly?month=${today.slice(0, 7)}`).set(auth)).status, 200);
  assert.equal((await client.get(`/api/sales/period-report?period=${today.slice(0, 7)}`).set(auth)).status, 200);
  // Reaching into tomorrow is fine: the report covers the days that exist.
  assert.equal((await client.get(`/api/kpis?from=${today}&to=${tomorrow}`).set(auth)).status, 200);
  // A missing date still means today, not an error.
  assert.equal((await client.get('/api/kpis').set(auth)).status, 200);
});

test('the same refusal covers the report and visit registers, not only the KPIs', async () => {
  // The KPI routes were fixed first. The same question — «show me next year» — was still answered
  // with an empty list by these three, and an empty list is indistinguishable from a quiet day.
  for (const path of ['/api/reports?from=2036-01-01&to=2036-01-02', '/api/daily-reports?from=2036-01-01&to=2036-01-02', '/api/visits?date=2036-01-01']) {
    const response = await client.get(path).set(auth);
    assert.equal(response.status, 400, `${path}: ${response.status}`);
    assert.equal(response.body.code, 'DATE_FUTURE', path);
  }
  // Today and an open-ended ask are still served: today is running, and no date means "everything".
  assert.equal((await client.get(`/api/reports?from=${today}&to=${today}`).set(auth)).status, 200);
  assert.equal((await client.get(`/api/visits?date=${today}`).set(auth)).status, 200);
  assert.equal((await client.get('/api/reports').set(auth)).status, 200);
});
