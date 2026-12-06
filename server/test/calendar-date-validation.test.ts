import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { isCalendarDate } from '../src/businessDate.js';

/**
 * `2026-02-30` is not a day.
 *
 * Every date field in the server validated `/^\d{4}-\d{2}-\d{2}$/`, which checks the shape and
 * nothing else — and `Date.parse('2026-02-30')` does not fail, it rolls forward to March 2nd. So
 * an expiry date typed a month short was accepted as a real date a month late, and the expiry
 * alert fired on the wrong day. For stock that is the difference between a lot being pulled off
 * the shelf in time and not.
 *
 * The round-trip in `isCalendarDate` catches it: a date that had to roll is not the date that was
 * sent. These tests hold that line, and hold the four routes that now use it.
 */
test('isCalendarDate: only days that exist', () => {
  const valid = ['2026-01-01', '2026-12-31', '2024-02-29', '2026-02-28', '2026-06-30'];
  const invalid = ['2026-02-30', '2026-02-29', '2026-04-31', '2026-06-31', '2026-13-01', '2026-00-10', '20260230', '2026-2-30', ''];
  for (const date of valid) assert.equal(isCalendarDate(date), true, `${date} should be valid`);
  for (const date of invalid) assert.equal(isCalendarDate(date), false, `${date} should be rejected`);
});

const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'cal@test.local', adminPassword: 'Password12345!',
});
const client = request(instance.app);
test.after(async () => instance.close());

let adminToken = '';
async function admin() {
  if (!adminToken) adminToken = (await client.post('/api/auth/login').send({ email: 'cal@test.local', password: 'Password12345!' })).body.token;
  return { Authorization: `Bearer ${adminToken}`, 'X-Mandoub-Client': 'admin' };
}

test('a lot cannot be received with a day that does not exist', async () => {
  const A = await admin();
  const warehouseId = (await client.post('/api/warehouse/warehouses').set(A).send({ name: 'المخزن الرئيسي' })).body.warehouse.id;
  const productId = (await client.post('/api/warehouse/products').set(A).send({ name: 'صنف اختبار', category: 'other', unit: 'علبة', unitSize: '1' })).body.product.id;
  await client.post('/api/warehouse/movements').set(A).send({ id: randomUUID(), kind: 'opening', toWarehouseId: warehouseId, productId, qty: 100 });

  const receive = (expiresOn: string | null) => client.post('/api/stock/lots').set(A)
    .send({ id: randomUUID(), warehouseId, productId, batch: 'B', expiresOn, qty: 10 });

  assert.equal((await receive('2026-02-30')).status, 400, 'February 30th must be refused');
  assert.equal((await receive('2026-04-31')).status, 400, 'April 31st must be refused');
  assert.equal((await receive('2024-02-29')).status, 201, 'a real leap day must be accepted');
  assert.equal((await receive('2027-06-30')).status, 201, 'an ordinary date must be accepted');
  // A delivery with no expiry date is a real case: the field stays optional.
  assert.equal((await receive(null)).status, 201, 'no expiry date must remain allowed');
});

test('an expense cannot be dated to a day that does not exist', async () => {
  const A = await admin();
  // `id` is the request id that makes a retry idempotent; without it the route refuses the body
  // before it ever looks at the date.
  const spend = (spentOn: string) => client.post('/api/stock/expenses').set(A)
    .send({ id: randomUUID(), spentOn, amount: 50, category: 'other', note: 'اختبار' });
  assert.equal((await spend('2026-02-30')).status, 400, 'February 30th must be refused');
  assert.equal((await spend('2026-11-02')).status, 201, 'a real date must be accepted');
});

test('an expense range cannot be bounded by a day that does not exist', async () => {
  const A = await admin();
  const list = (from: string, to: string) => client.get(`/api/stock/expenses?from=${from}&to=${to}`).set(A);
  assert.equal((await list('2026-02-30', '2026-03-01')).status, 400, 'a rolled-over boundary must be refused');
  assert.equal((await list('2026-02-01', '2026-02-28')).status, 200, 'a real range must be accepted');
});

test('a daily report cannot be dated to a day that does not exist', async () => {
  const A = await admin();
  await client.post('/api/reps').set(A).send({ name: 'مهندس اختبار', email: 'calrep@test.local', password: 'EngineerPass123', phone: '010', region: 'الإسكندرية' });
  const token = (await client.post('/api/auth/login').send({ email: 'calrep@test.local', password: 'EngineerPass123' })).body.token;
  const R = { Authorization: `Bearer ${token}`, 'X-Mandoub-Client': 'engineer' };
  const report = (reportDate: string) => client.post('/api/daily-reports').set(R)
    .send({ engineerName: 'مهندس اختبار', reportDate, leftAt: '09:00', returnedAt: '17:00', circumstances: 'عادي' });
  // The body is otherwise incomplete on purpose: the date must be refused on its own merit, so a
  // 400 for «no visits» would hide whether the date check ran. The message names the date.
  const bad = await report('2026-02-30');
  assert.equal(bad.status, 400);
  const good = await report('2026-11-02');
  assert.equal(good.status, 400, 'still refused — but for the missing visit, not the date');
  assert.match(String(bad.body.error), /التاريخ|بيانات التقرير/);
});
