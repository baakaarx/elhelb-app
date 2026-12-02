import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';

/**
 * The report feed used to stop at 300 rows with no way past them.
 *
 * That is not a display choice, it is a data-access bug: an office that reviewed a backlog of four
 * hundred reports could never reach the last hundred, and no filter made them appear. The page is
 * now offset-addressable and says whether there is more, so a screen showing «٣٠٠ من ٤٠٠» is telling
 * the truth rather than guessing.
 */
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
  // The test writes four hundred reports on purpose; the production limit is 600 a minute.
  apiRateLimit: { windowMs: 60_000, limit: 100_000 },
});
test.after(async () => instance.close());
const client = request(instance.app);
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'office@test.local', password: 'AdminPassword123!' })).body.token}` };
const repEmail = 'rep-reports@test.local';
instance.store.run('INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES (?,?,?,?,?,?)',
  randomUUID(), 'مهندس تقارير', repEmail, hashPassword('RepPassword123!'), 'rep', Date.now());
const rep = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: repEmail, password: 'RepPassword123!' })).body.token}` };

const TOTAL = 340;
for (let index = 0; index < TOTAL; index += 1) {
  const created = await client.post('/api/reports').set(rep).send({
    id: randomUUID(), type: 'visit', title: `تقرير ${index}`, body: '',
  });
  assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
}

test('the feed says there is more rather than silently stopping at its page size', async () => {
  const first = (await client.get('/api/reports?limit=100').set(office)).body;
  assert.equal(first.reports.length, 100);
  assert.equal(first.hasMore, true, 'three hundred and forty reports exist');
  assert.equal(first.limit, 100);
  assert.equal(first.offset, 0);
});

test('every report is reachable by paging, including the oldest ones', async () => {
  const seen = new Set<string>();
  for (let offset = 0; offset < TOTAL; offset += 100) {
    const page = (await client.get(`/api/reports?limit=100&offset=${offset}`).set(office)).body;
    for (const report of page.reports) seen.add(report.id);
    assert.equal(page.offset, offset);
  }
  assert.equal(seen.size, TOTAL, 'no report is unreachable');
  const last = (await client.get(`/api/reports?limit=100&offset=${TOTAL - 100}`).set(office)).body;
  assert.equal(last.hasMore, false, 'the last page says so');
});

test('a page never repeats a row across offsets', async () => {
  const first = (await client.get('/api/reports?limit=50&offset=0').set(office)).body.reports.map((r: { id: string }) => r.id);
  const second = (await client.get('/api/reports?limit=50&offset=50').set(office)).body.reports.map((r: { id: string }) => r.id);
  assert.equal(new Set([...first, ...second]).size, 100, 'the two pages are disjoint');
});

test('a silly limit is clamped instead of returning the whole table', async () => {
  const page = (await client.get('/api/reports?limit=99999').set(office)).body;
  assert.equal(page.limit, 500);
  assert.equal(page.reports.length, 340, 'there are only 340 rows to return');
  assert.equal(page.hasMore, false);
  const none = (await client.get('/api/reports?limit=0').set(office)).body;
  assert.equal(none.limit, 1, 'a zero is treated as «at least one», not as «everything»');
});

test('a rep still sees only their own reports, on every page', async () => {
  const page = (await client.get('/api/reports?limit=100&offset=300').set(rep)).body;
  assert.equal(page.reports.length, 40);
  const other = instance.store.get('SELECT user_id AS userId FROM reports LIMIT 1')!.userId as string;
  assert.equal(page.reports.every((r: { userId: string }) => r.userId === other), true);
});
