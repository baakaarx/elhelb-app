import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * Deleting an engineer must never delete money.
 *
 * `reports.user_id` is `ON DELETE CASCADE`, and `reports` holds two different things: an
 * engineer's notes and expenses, and a row with `type='collection'` carrying an `amount` — a
 * receipt that the monthly register files with the accountant. The field-collection screen is
 * closed (`FIELD_COLLECTION_DISABLED`), but production databases still carry the rows it wrote.
 *
 * The deletion gate only looked at `field_collections_v1`. So a legacy receipt walked straight
 * into the CASCADE: the confirm step counted it as «تقرير» and never mentioned a pound, the
 * delete returned 200, and the company's record of collected money was gone with the account.
 * Deactivating the account («أوقف الحساب») keeps the ledger, which is the same answer the
 * approved-collections gate already gives.
 */
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'rep-delete@test.local', adminPassword: 'Password12345!',
  loginRateLimit: { windowMs: 60000, limit: 5000 }, loginAccountLimit: 500,
});
const { store } = instance;
const client = request(instance.app);
test.after(async () => instance.close());
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'rep-delete@test.local', password: 'Password12345!' })).body.token}` };

const makeRep = async (label: string) => {
  const created = await client.post('/api/reps').set(office)
    .send({ name: `مهندس ${label}`, email: `del.${label}.${randomUUID()}@test.local`, password: 'Password12345!', region: 'الإسكندرية' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.user.id as string;
};
/** A legacy receipt, inserted directly: the route that used to write one is closed. */
const receipt = (userId: string, amount: number) => {
  const id = randomUUID();
  store.run(`INSERT INTO reports(id,user_id,shift_id,type,title,body,customer,amount,lat,lng,accuracy,status,created_at)
    VALUES (?,?,NULL,'collection','تحصيل ميداني','','عميل',?,NULL,NULL,NULL,'reviewed',?)`,
    id, userId, amount, Date.now());
  return id;
};
const note = (userId: string) => {
  const id = randomUUID();
  store.run(`INSERT INTO reports(id,user_id,shift_id,type,title,body,customer,amount,lat,lng,accuracy,status,created_at)
    VALUES (?,?,NULL,'note','ملاحظة','','عميل',NULL,NULL,NULL,NULL,'new',?)`, id, userId, Date.now());
  return id;
};

test('a rep holding a collection receipt cannot be deleted, and the money stays', async () => {
  const repId = await makeRep('receipt');
  receipt(repId, 50000); // 500 EGP
  const res = await client.delete(`/api/reps/${repId}`).set(office).send({ confirm: true });
  assert.equal(res.status, 409, 'deletion must be refused, not cascade the receipt away');
  assert.equal(res.body.code, 'REP_HAS_APPROVED_COLLECTIONS');
  assert.equal(res.body.legacyCollections, 1);
  // The account and the money are both still there — the point of refusing.
  assert.ok(store.get('SELECT 1 FROM users WHERE id=?', repId), 'the account survives');
  const kept = store.get("SELECT COUNT(*) AS c, COALESCE(SUM(amount),0) AS s FROM reports WHERE user_id=? AND type='collection' AND amount>0", repId)!;
  assert.equal(Number(kept.c), 1);
  assert.equal(Number(kept.s), 50000);
});

test('a zero-amount collection row is not money and does not block the deletion', async () => {
  const repId = await makeRep('zero');
  receipt(repId, 0);
  note(repId);
  const res = await client.delete(`/api/reps/${repId}`).set(office).send({ confirm: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(store.get('SELECT 1 FROM users WHERE id=?', repId), undefined);
});

test('the confirm step counts the money separately from the reports, in pounds', async () => {
  const repId = await makeRep('preview');
  receipt(repId, 75000);
  receipt(repId, 25000);
  note(repId);
  const impact = await client.get(`/api/reps/${repId}/impact`).set(office);
  assert.equal(impact.status, 200);
  // Two notes would be two reports; the receipts are not reports.
  assert.equal(impact.body.reports, 1, 'a receipt must not be counted as a field report');
  assert.equal(impact.body.collectionReceipts, 2);
  assert.equal(impact.body.collectionAmount, 1000, 'two receipts totalling 1000 EGP');
});

test('a plain rep with notes and no money is still deletable', async () => {
  const repId = await makeRep('plain');
  note(repId);
  const res = await client.delete(`/api/reps/${repId}`).set(office).send({ confirm: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.removed.reports, 1);
  assert.equal(res.body.removed.collectionReceipts, 0);
});

test('the monthly register counts a receipt as money, not as a field report', async () => {
  const repId = await makeRep('monthly');
  receipt(repId, 50000);
  note(repId);
  const month = new Date().toLocaleDateString('sv-SE', { timeZone: 'Africa/Cairo' }).slice(0, 7);
  const res = await client.get(`/api/monthly?month=${month}`).set(office);
  assert.equal(res.status, 200);
  const row = (res.body.rows as Array<{ repId: string; reports: number; collected: number }>).find(r => r.repId === repId);
  assert.ok(row, 'the rep must have a row in this month');
  // One note is one report; the 500 EGP is collected, not a report.
  assert.equal(row.reports, 1, 'the receipt was counted as a report');
  /*
   * Pounds. The register's column header says «(ج.م)», the CSV and the .xlsx print the same
   * header, and both screens append «ج.م» to the number — but the API used to hand over the
   * piaster value, so an engineer who collected 500 read «50,000». A hundredfold error in the
   * file the company gives its accountant.
   */
  assert.equal(row.collected, 500, 'money must be pounds, not piasters');
});
