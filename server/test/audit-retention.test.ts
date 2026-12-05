import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { Store } from '../src/db.js';

/*
 * The audit trail has no retention cutoff, and that is deliberate: it is the record of who changed
 * what, and the office needs it after the operational rows are gone. What was not deliberate is that
 * it was also a copy of the most personal rows in the database — `shift.start` with the engineer's
 * latitude and longitude and the id of his handset, `shift.idle_report` with the free-text reason he
 * typed — kept forever, outside the window the privacy policy promises, and untouched by deleting
 * the account. A year of that is a location history of the whole team.
 *
 * Three things had to change and each has a test: stop writing it, clear what was already written
 * once it is past the window, and detach it from the person when the account is deleted.
 */
const instance = createApp({ dbPath: ':memory:', production: false, adminEmail: 'audit@test.local', adminPassword: 'AdminPassword123!', retentionDays: 30, loginRateLimit: { windowMs: 60000, limit: 5000 } });
const client = request(instance.app);
test.after(async () => instance.close());
const adminToken = (await client.post('/api/auth/login').send({ email: 'audit@test.local', password: 'AdminPassword123!' })).body.token;
const admin = { Authorization: `Bearer ${adminToken}` };

async function makeRep(tag: string) {
  const email = `audit-${tag}-${randomUUID().slice(0, 6)}@test.local`;
  const created = await client.post('/api/reps').set(admin).send({ name: `مهندس ${tag}`, email, password: 'RepPassword123!', region: 'الاسكندرية' });
  const token = (await client.post('/api/auth/login').send({ email, password: 'RepPassword123!' })).body.token;
  return { id: created.body.user.id as string, email, auth: { Authorization: `Bearer ${token}` } };
}

test('starting a shift no longer writes coordinates or a handset id into the trail', async () => {
  const rep = await makeRep('start');
  const started = await client.post('/api/shifts/start').set(rep.auth).send({ consentVersion: '1.0', deviceId: 'handset-audit-1', location: { lat: 31.2461, lng: 29.9187, accuracy: 6 } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const row = instance.store.get("SELECT metadata FROM audit_log WHERE user_id=? AND action='shift.start'", rep.id);
  assert.ok(row, 'the shift start is still recorded');
  const metadata = String(row!.metadata);
  assert.ok(!metadata.includes('31.2461'), `latitude leaked: ${metadata}`);
  assert.ok(!metadata.includes('29.9187'), `longitude leaked: ${metadata}`);
  assert.ok(!metadata.includes('handset-audit-1'), `device id leaked: ${metadata}`);
  assert.ok(metadata.includes('1.0'), 'the consent version is still there — that is the point of the row');
});

test('a stillness reason is not copied into the trail', async () => {
  const rep = await makeRep('idle');
  await client.post('/api/shifts/start').set(rep.auth).send({ consentVersion: '1.0', deviceId: 'handset-audit-2', location: { lat: 31.2, lng: 29.9, accuracy: 6 } });
  const reason = 'استنيت العميل يفتح المخزن';
  const reported = await client.post('/api/shifts/idle').set(rep.auth).send({ reason, deviceId: 'handset-audit-2', location: { lat: 31.2, lng: 29.9, accuracy: 6 } });
  assert.ok([200, 201].includes(reported.status), JSON.stringify(reported.body));
  const rows = instance.store.all("SELECT metadata FROM audit_log WHERE user_id=? AND action='shift.idle_report'", rep.id);
  for (const row of rows) assert.ok(!String(row.metadata).includes(reason), `the typed reason leaked into the trail: ${row.metadata}`);
});

test('coordinate rows written before the fix are cleared once they are past the window', async () => {
  // A database that has been running for a year already holds rows this code no longer writes.
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-audit-'));
  const file = join(dir, 'legacy.db');
  try {
    const store = new Store(file);
    const old = Date.now() - 400 * 86400000;
    store.run('INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES (?,?,?,?,?,?)', 'legacy-rep', 'قديم', 'legacy@mandoub.test', 'salt:hash', 'rep', old);
    store.run('INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES (?,?,?,?)', 'legacy-rep', 'shift.start', old, JSON.stringify({ lat: 31.2461, lng: 29.9187, deviceId: 'old-handset' }));
    store.run('INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES (?,?,?,?)', 'legacy-rep', 'shift.idle_report', old, JSON.stringify({ reason: 'سبب قديم', idleMinutes: 30 }));
    store.run('INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES (?,?,?,?)', 'legacy-rep', 'rep.create', old, JSON.stringify({ repId: 'legacy-rep' }));
    store.cleanup(30);
    const start = store.get("SELECT metadata FROM audit_log WHERE action='shift.start'")!;
    assert.equal(String(start.metadata), '{}', 'the old coordinates are gone');
    const idle = store.get("SELECT metadata FROM audit_log WHERE action='shift.idle_report'")!;
    assert.equal(String(idle.metadata), '{}', 'the old reason is gone');
    // The financial and structural history is untouched — it is why the table has no cutoff.
    const other = store.get("SELECT metadata FROM audit_log WHERE action='rep.create'")!;
    assert.ok(String(other.metadata).includes('legacy-rep'), 'unrelated history is not cleared');
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('deleting an account detaches the rows it wrote from the person', async () => {
  const rep = await makeRep('delete');
  await client.post('/api/shifts/start').set(rep.auth).send({ consentVersion: '1.0', deviceId: 'handset-audit-3', location: { lat: 31.2, lng: 29.9, accuracy: 6 } });
  const before = Number(instance.store.get('SELECT COUNT(*) AS c FROM audit_log WHERE user_id=?', rep.id)?.c || 0);
  assert.ok(before > 0, 'the account wrote audit rows');
  const deleted = await client.delete('/api/me').set(rep.auth).send({ confirm: true, email: rep.email });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(Number(instance.store.get('SELECT COUNT(*) AS c FROM audit_log WHERE user_id=?', rep.id)?.c || 0), 0, 'nothing still points at the deleted id');
  const opaque = `deleted:${rep.id.slice(0, 8)}`;
  const attached = Number(instance.store.get('SELECT COUNT(*) AS c FROM audit_log WHERE user_id=?', opaque)?.c || 0);
  assert.ok(attached >= before, `the history is kept under the opaque prefix (${attached} rows)`);
});
