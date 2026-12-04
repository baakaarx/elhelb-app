import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * Deleting an engineer must not erase the money trail behind him.
 *
 * `field_collections_v1.rep_id` was declared `ON DELETE CASCADE`, so removing an account silently
 * removed every collection request he filed — approved ones included. Each approved request is the
 * paperwork behind a real office receipt, and that receipt's `request_json` points back at the
 * request id, so the trail ended at a row nobody could produce. Worse, the deletion preview never
 * counted them: the manager confirmed a number smaller than what actually disappeared.
 */
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
  apiRateLimit: { windowMs: 60_000, limit: 100_000 },
});
test.after(async () => { await instance.close(); });
const client = request(instance.app);
const { store } = instance;
const office = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'office@test.local', password: 'AdminPassword123!' })).body.token}` };

async function engineer() {
  const email = `deletion-${randomUUID()}@test.local`;
  const created = await client.post('/api/reps').set(office).send({
    name: `مهندس حذف ${randomUUID().slice(0, 6)}`, email, password: 'RepPassword123!', region: 'القاهرة',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const login = await client.post('/api/auth/login').send({ email, password: 'RepPassword123!' });
  return {
    id: String(created.body.user.id),
    as: { Authorization: `Bearer ${login.body.token}` },
  };
}

async function customerFor(repId: string) {
  const created = await client.post('/api/customers').set(office).send({
    name: `عميل تحصيل ${randomUUID()}`, repId,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return String(created.body.customer.id);
}

test('an approved collection blocks deleting the engineer, instead of vanishing with him', async () => {
  const rep = await engineer();
  const customerId = await customerFor(rep.id);

  const collectionId = randomUUID();
  assert.equal((await client.post('/api/field-collections').set(rep.as).send({
    id: collectionId, customerId, amount: 500,
  })).status, 201);
  assert.equal((await client.patch(`/api/field-collections/${collectionId}`).set(office).send({
    decision: 'approve', reason: 'وصلت الخزنة',
  })).status, 200);

  const refused = await client.delete(`/api/reps/${rep.id}`).set(office).send({ confirm: true });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'REP_HAS_APPROVED_COLLECTIONS');
  assert.equal(refused.body.approvedCollections, 1);

  // Nothing moved: the request, the receipt and the receipt's reference all still line up.
  const kept = store.get('SELECT status,receipt_id FROM field_collections_v1 WHERE id=?', collectionId);
  assert.equal(String(kept?.status), 'approved', 'the approved request survived');
  const receipt = store.get('SELECT request_json FROM office_receipts_v1 WHERE id=?', collectionId);
  assert.ok(receipt, 'the office receipt survived');
  assert.equal(JSON.parse(String(receipt?.request_json)).collectionId, collectionId, 'the receipt still cites its request');
  assert.ok(store.get('SELECT id FROM users WHERE id=?', rep.id), 'the account was not removed');
  store.run('DELETE FROM office_receipts_v1 WHERE id=?', collectionId);
  store.run('DELETE FROM field_collections_v1 WHERE id=?', collectionId);
});

test('a pending collection is counted in the preview and is not silently erased either', async () => {
  const rep = await engineer();
  const customerId = await customerFor(rep.id);
  const collectionId = randomUUID();
  assert.equal((await client.post('/api/field-collections').set(rep.as).send({
    id: collectionId, customerId, amount: 250,
  })).status, 201);

  // No approval yet, so nothing points at a receipt and the delete is allowed. The preview must
  // name the request it is about to remove: the count used to be absent while the CASCADE took it.
  const removed = await client.delete(`/api/reps/${rep.id}`).set(office).send({ confirm: true });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(removed.body.removed.fieldCollections, 1, 'the manager was told what would disappear');
  assert.equal(store.get('SELECT id FROM field_collections_v1 WHERE id=?', collectionId), undefined,
    'a request that never became money goes with the account');
  assert.ok(store.get('SELECT id FROM audit_log WHERE action=? AND metadata LIKE ?', 'rep.delete', `%${rep.id}%`),
    'the deletion itself is still recorded');
});

test('the foreign key refuses a delete that the route does not know about', async () => {
  // The route is the only writer today, but RESTRICT is the guarantee: a stray `DELETE FROM users`
  // in a future migration cannot take the collection with it.
  const rep = await engineer();
  const customerId = await customerFor(rep.id);
  const collectionId = randomUUID();
  assert.equal((await client.post('/api/field-collections').set(rep.as).send({
    id: collectionId, customerId, amount: 100,
  })).status, 201);

  assert.throws(() => store.run('DELETE FROM users WHERE id=?', rep.id), /FOREIGN KEY|constraint/i);
  assert.ok(store.get('SELECT id FROM field_collections_v1 WHERE id=?', collectionId), 'the row is still there');
  store.run('DELETE FROM field_collections_v1 WHERE id=?', collectionId);
});

test('a database created before this change is rebuilt with RESTRICT and keeps its rows', async () => {
  // A migration that only fixes new databases leaves every installation running on the old one.
  // This builds a file with the old CASCADE declaration and opens it through the real Store.
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Store } = await import('../src/db.js');

  const directory = mkdtempSync(join(tmpdir(), 'elhelp-migrate-'));
  try {
    const path = join(directory, 'old.db');
    // Build a current database with the real store, then hand-rewrite just this one foreign key to
    // the old CASCADE form. Hand-writing the whole schema would test my copy of it, not the code.
    const seed = new Store(path);
    seed.run("INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES ('u1','مهندس','a@b.c','h','rep',0)");
    seed.run("INSERT INTO customers(id,name,created_at,updated_at) VALUES ('c1','عميل',0,0)");
    seed.run(`INSERT INTO field_collections_v1 (id,customer_id,rep_id,rep_name,amount_piasters,status,receipt_id,created_at)
      VALUES ('fc1','c1','u1','مهندس',500,'approved','fc1',0)`);
    seed.close();

    const raw = new DatabaseSync(path);
    raw.exec('PRAGMA foreign_keys=OFF');
    raw.exec(`
      CREATE TABLE old_shape (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
        rep_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        rep_name TEXT NOT NULL,
        amount_piasters INTEGER NOT NULL CHECK(amount_piasters > 0),
        note TEXT NOT NULL DEFAULT '', receipt_image TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
        decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        decided_by_name TEXT NOT NULL DEFAULT '', decision_reason TEXT NOT NULL DEFAULT '',
        decided_at INTEGER, receipt_id TEXT, created_at INTEGER NOT NULL
      );
      INSERT INTO old_shape SELECT * FROM field_collections_v1;
      DROP TABLE field_collections_v1;
      ALTER TABLE old_shape RENAME TO field_collections_v1;
    `);
    raw.close();

    const migrated = new Store(path);
    const sql = String(migrated.get("SELECT sql FROM sqlite_master WHERE name='field_collections_v1'")?.sql ?? '');
    assert.ok(!sql.includes('CASCADE'), 'the cascade is gone');
    assert.match(sql, /rep_id[^,]*RESTRICT/, 'the engineer can no longer take the row with him');
    const row = migrated.get("SELECT id,rep_id,status,receipt_id FROM field_collections_v1 WHERE id='fc1'");
    assert.equal(String(row?.rep_id), 'u1', 'the row and its links survived the rebuild');
    assert.equal(String(row?.status), 'approved');
    assert.throws(() => migrated.run("DELETE FROM users WHERE id='u1'"), /FOREIGN KEY|constraint/i);
    migrated.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
