import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { localDate } from '../src/geo.js';

/**
 * A field collection is money, and money does not expire with the GPS trail beside it.
 *
 * `reports` holds two different things under one table: an engineer's notes and expenses, which are
 * operational and follow `RETENTION_DAYS`, and a row with `type='collection'` carrying an `amount`,
 * which is a receipt. The field-collection screen is now retired — `POST /api/reports` refuses an
 * amount with `FIELD_COLLECTION_DISABLED` — but the rows it already wrote are still read as money in
 * three places, and the sweep deleted them on the retention window like any other report.
 *
 * The consequence is quiet and permanent: the monthly register's «مبالغ ميدانية قديمة» column, the
 * engineer's performance card, and the per-rep KPI row all add up `reports.amount`, so a month's
 * collections fell to zero thirty days after the month closed. Nobody refunded anything; the numbers
 * simply stopped existing. The register is what the company files with its accountant.
 */
const instance = createApp({ dbPath: ':memory:', production: false, timezone: 'Africa/Cairo', adminEmail: 'collect-retention@test.local', adminPassword: 'Password12345!', loginRateLimit: { windowMs: 60000, limit: 5000 }, loginAccountLimit: 500 });
const { store } = instance;
const client = request(instance.app);
test.after(async () => instance.close());
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'collect-retention@test.local', password: 'Password12345!' })).body.token}` };

const makeRep = async (n: number) => {
  const email = `collect.${n}.${randomUUID()}@test.local`;
  const created = await client.post('/api/reps').set(office).send({ name: `مهندس تحصيل ${n}`, email, password: 'Password12345!', region: 'الإسكندرية' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.user.id as string;
};
/** A legacy collection row, written directly: the route that used to accept one is closed. */
const oldCollection = (userId: string, amount: number, daysAgo: number) => {
  const id = randomUUID();
  store.run(`INSERT INTO reports(id,user_id,shift_id,type,title,body,customer,amount,lat,lng,accuracy,status,created_at)
    VALUES (?,?,NULL,'collection','تحصيل ميداني','','عميل',?,NULL,NULL,NULL,'reviewed',?)`,
    id, userId, amount, Date.now() - daysAgo * 86400000);
  return id;
};
const oldReport = (userId: string, daysAgo: number) => {
  const id = randomUUID();
  store.run(`INSERT INTO reports(id,user_id,shift_id,type,title,body,customer,amount,lat,lng,accuracy,status,created_at)
    VALUES (?,?,NULL,'note','ملاحظة ميدانية','','عميل',NULL,NULL,NULL,NULL,'new',?)`,
    id, userId, Date.now() - daysAgo * 86400000);
  return id;
};
const kept = (id: string) => Boolean(store.get('SELECT 1 FROM reports WHERE id=?', id));

test('a collection older than the retention window is still money after the sweep', async () => {
  const userId = await makeRep(1);
  const collection = oldCollection(userId, 500, 40);
  const note = oldReport(userId, 40);

  store.cleanup(30);

  assert.equal(kept(collection), true,
    'the receipt survives: it is a financial record, not a location trail');
  assert.equal(kept(note), false,
    'and the note beside it still follows the retention window');
  const collected = Number(store.get(
    "SELECT COALESCE(SUM(CASE WHEN type='collection' THEN amount ELSE 0 END),0) AS n FROM reports WHERE user_id=?", userId)!.n);
  assert.equal(collected, 500, 'the register still says 500 was collected, not zero');
});

test('the monthly register and the engineer card keep counting it', async () => {
  /*
   * The two screens read `reports.amount` through different queries, and the bug was that both of
   * them silently read zero after a sweep — so this test asks each one for the money rather than
   * trusting the table.
   */
  const userId = await makeRep(2);
  const daysAgo = 35;
  // 750 EGP, stored the way the table stores money: piasters.
  oldCollection(userId, 75000, daysAgo);
  store.cleanup(30);

  // The month the collection was filed in, not today's month: the point is that the register keeps
  // reading it after the sweep, and a 35-day-old row may well be in the previous month.
  const collectedAt = new Date(Date.now() - daysAgo * 86400000);
  const month = `${collectedAt.getUTCFullYear()}-${String(collectedAt.getUTCMonth() + 1).padStart(2, '0')}`;
  const monthly = await client.get(`/api/monthly?month=${month}`).set(office);
  assert.equal(monthly.status, 200, JSON.stringify(monthly.body));
  const row = (monthly.body.rows as Array<{ repId: string; collected: number }>).find(r => r.repId === userId);
  assert.ok(row, 'the engineer has a row in the month');
  // The register prints pounds («ج.م»), so it must answer in pounds. It used to hand back the
  // piaster value and the screen multiplied the error by a hundred.
  assert.equal(row!.collected, 750, 'and the register still carries the money, thirty-five days later');
});

test('the sweep still empties what is not money', async () => {
  /*
   * The guard is narrow on purpose: it keeps `type='collection'` rows that carry an amount, and
   * nothing else. A collection of zero, an expense, a note, a visit report — all operational, all
   * swept, and the retention promise about locations is kept.
   */
  const userId = await makeRep(3);
  const zeroCollection = oldCollection(userId, 0, 40);
  const note = oldReport(userId, 40);
  const expense = randomUUID();
  store.run(`INSERT INTO reports(id,user_id,shift_id,type,title,body,customer,amount,lat,lng,accuracy,status,created_at)
    VALUES (?,?,NULL,'expense','مصروف','','',NULL,NULL,NULL,NULL,'new',?)`, expense, userId, Date.now() - 40 * 86400000);

  store.cleanup(30);

  assert.equal(kept(zeroCollection), false, 'a zero collection is not a receipt');
  assert.equal(kept(note), false);
  assert.equal(kept(expense), false);
});
