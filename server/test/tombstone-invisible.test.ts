import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { DELETED_REP_ID } from '../src/db.js';

/*
 * The reserved row that owns a deleted account's approved collections has to satisfy the foreign key,
 * which means it has to be a real row in `users`. That makes it the most dangerous kind of row in the
 * database: it exists, it has role 'rep', and every list of engineers, every KPI table and every
 * colour picker reads that role. If it leaks into any of them, the office sees an engineer who never
 * existed, with orphaned receipts, and a colour that a real engineer cannot use.
 *
 * It is invisible because nothing lists an inactive engineer — and these tests are what keeps that
 * true if someone later drops an `active=1` filter for a good reason on a different screen.
 */
const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'tomb@test.local', adminPassword: 'AdminPassword123!', retentionDays: 365, loginRateLimit: { windowMs: 60000, limit: 5000 } });
const client = request(instance.app);
test.after(async () => instance.close());
const adminToken = (await client.post('/api/auth/login').send({ email: 'tomb@test.local', password: 'AdminPassword123!' })).body.token;
const admin = { Authorization: `Bearer ${adminToken}` };

test('the reserved row cannot sign in, with any password', async () => {
  // An empty password is refused by the schema before any lookup, which is also fine.
  for (const password of ['x', 'AdminPassword123!']) {
    const attempt = await client.post('/api/auth/login').send({ email: 'deleted-account@invalid.local', password });
    assert.equal(attempt.status, 401, `a login attempt answered ${attempt.status}`);
    assert.equal(attempt.body.token, undefined);
  }
});

test('the reserved row is not an engineer in any list the office sees', async () => {
  await client.post('/api/reps').set(admin).send({ name: 'مهندس حقيقي', email: `real-${randomUUID().slice(0, 6)}@test.local`, password: 'RepPassword123!', region: 'الاسكندرية' });
  const reps = await client.get('/api/reps').set(admin);
  assert.equal(reps.status, 200);
  const ids = (reps.body.reps || reps.body).map((rep: { id: string }) => rep.id);
  assert.ok(!ids.includes(DELETED_REP_ID), 'the reserved row is not listed as an engineer');
  // The overview feeds the live dashboard and the KPI table.
  const overview = instance.overview();
  assert.ok(!overview.reps.some((rep: { id: string }) => rep.id === DELETED_REP_ID), 'not in the overview either');
  const kpis = await client.get('/api/kpis?from=2026-01-01&to=2026-01-31').set(admin);
  assert.equal(kpis.status, 200);
  assert.ok(!kpis.body.rows.some((row: { repId: string }) => row.repId === DELETED_REP_ID), 'not in the KPI table');
});

test('the reserved row cannot be deleted, so the paperwork it owns is never orphaned', async () => {
  // It has role 'rep', so the manager's delete route would happily accept it. Deleting it would hit
  // the same RESTRICT that started all this — but as a 500 during an ordinary click.
  const attempt = await client.delete(`/api/reps/${DELETED_REP_ID}`).set(admin).send({ confirm: true });
  assert.ok(attempt.status === 404 || attempt.status === 409, `answered ${attempt.status}`);
  assert.ok(instance.store.get('SELECT 1 FROM users WHERE id=?', DELETED_REP_ID), 'the row still exists');
});
