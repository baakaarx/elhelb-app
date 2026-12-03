import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { Store } from '../src/db.js';

/**
 * Receipt photos live in a column, so the database grows with the field work.
 *
 * A photo is up to 400 KB; a month of collections is megabytes, and every backup carries them. The
 * operator needs to see the curve while it is still a curve — the alternative is learning about it
 * from a failed write on a full disk.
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

test('the storage report is for the office only', async () => {
  const repEmail = `storage-${Date.now()}@test.local`;
  assert.equal((await client.post('/api/reps').set(office).send({ name: 'مهندس', email: repEmail, password: 'RepPassword123!', region: 'القاهرة' })).status, 201);
  const rep = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: repEmail, password: 'RepPassword123!' })).body.token}` };
  assert.equal((await client.get('/api/storage').set(rep)).status, 403);
  assert.equal((await client.get('/api/storage')).status, 401);
});

test('it reports the size, the free space, and the largest tables', async () => {
  const report = await client.get('/api/storage').set(office);
  assert.equal(report.status, 200);
  assert.ok(report.body.bytes > 0, 'a real file has a size');
  assert.ok(Number.isFinite(report.body.megabytes));
  assert.ok(Array.isArray(report.body.tables) && report.body.tables.length > 0, 'the tables are named');
  assert.ok(report.body.tables.every((row: any) => typeof row.table === 'string' && Number.isInteger(row.rows)));
  // Largest first: the point of the list is to show what is growing.
  const rows = report.body.tables.map((row: any) => row.rows);
  assert.deepEqual(rows, [...rows].sort((a: number, b: number) => b - a));
});

test('the bytes held by receipt photos are reported separately', async () => {
  const before = (await client.get('/api/storage').set(office)).body.receiptsBytes;
  const repEmail = `photo-${Date.now()}@test.local`;
  const repCreated = await client.post('/api/reps').set(office).send({ name: 'مهندس صور', email: repEmail, password: 'RepPassword123!', region: 'القاهرة' });
  const repId = repCreated.body.user.id;
  const rep = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: repEmail, password: 'RepPassword123!' })).body.token}` };
  const customer = (await client.post('/api/customers').set(office).send({ name: `عميل صور ${Date.now()}`, repId })).body.customer.id;

  // 60 KB of base64 is roughly 45 KB of image: enough to move the number visibly.
  const image = 'data:image/jpeg;base64,' + Buffer.alloc(60 * 1024, 7).toString('base64');
  const filed = await client.post('/api/field-collections').set(rep).send({ id: randomUUID(), customerId: customer, amount: 50, note: 'بصورة', receiptImage: image });
  assert.equal(filed.status, 201, JSON.stringify(filed.body));

  const after = (await client.get('/api/storage').set(office)).body.receiptsBytes;
  assert.ok(after > before, `the photo is counted: ${before} -> ${after}`);
  assert.ok(after - before >= 60 * 1024, 'and the figure is the stored text, not a rounded guess');
  // The table it lives in is the one the report names it under.
  assert.ok(instance.store.get("SELECT 1 FROM field_collections_v1 WHERE LENGTH(receipt_image) > 0"));
});

test('the free space on disk is not the free pages inside the file', async () => {
  // The two figures answer different questions: `freeBytes` is pages inside the file a VACUUM would
  // give back, `diskFreeBytes` is what the disk has left. Reading one as the other says «there is
  // room» right before a write fails.
  const report = await client.get('/api/storage').set(office);
  assert.equal(report.body.diskFreeBytes, null, 'an in-memory database has no disk to measure');
  assert.ok(typeof report.body.freeBytes === 'number' && report.body.freeBytes >= 0);

  // A file-backed store answers the second question for real.
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-storage-'));
  const disk = new Store(join(dir, 'storage.sqlite'));
  try {
    const free = disk.diskFreeBytes();
    assert.ok(free !== null && free > 0, `a real disk has room: ${free}`);
    // And the in-file figure stays its own number: the file is small, so it is not the disk's.
    const inside = disk.storage();
    assert.ok(inside.freeBytes <= inside.bytes, 'free pages are part of the file');
    assert.notEqual(free, inside.freeBytes, 'the disk and the file do not have the same free space');
  } finally { disk.db.close(); rmSync(dir, { recursive: true, force: true }); }
});
