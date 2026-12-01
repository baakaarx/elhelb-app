import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * A cached figure must never outlive the data it was computed from.
 *
 * `/api/kpis` is cached for thirty seconds because a month for the whole team is hundreds of
 * thousands of fixes. Every route that writes something the page counts is supposed to evict it —
 * and the retention sweep was not one of them. On a real installation the hourly sweep deletes
 * location points, reports, daily reports and visits older than RETENTION_DAYS, so for the rest of
 * the cache window the office read a report that no longer existed in any row of the database.
 * Nobody can tell a stale number from a real one on screen, and a zeroed-but-nonzero figure is
 * exactly what gets filed as a monthly report.
 */
const dir = mkdtempSync(join(tmpdir(), 'elhelp-kpi-cache-'));
const app = createApp({ dbPath: join(dir, 'cache.db'), production: false, timezone: 'Africa/Cairo',
  adminEmail: 'cache@test.local', adminPassword: 'AdminPassword123!', retentionDays: 30,
  loginAccountLimit: 500, loginRateLimit: { windowMs: 60000, limit: 5000 } });
const client = request(app.app);
test.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

const day = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(ms);
/** supertest parses a workbook as text unless the body is collected as bytes. */
const bytes = (response: request.Response, done: (error: Error | null, body?: Buffer) => void) => {
  const chunks: Buffer[] = [];
  response.on('data', (chunk: Buffer) => chunks.push(chunk));
  response.on('end', () => done(null, Buffer.concat(chunks)));
};

test('a row removed by the retention sweep disappears from the cached register', async () => {
  const auth = { Authorization: `Bearer ${(await client.post('/api/auth/login').send({ email: 'cache@test.local', password: 'AdminPassword123!' })).body.token}` };
  const created = await client.post('/api/reps').set(auth).send({ name: 'مهندس تقرير قديم', email: 'old@test.local', password: 'RepPassword123!', region: 'القاهرة' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const rep = created.body.user;
  // Forty days back: inside the range the office may still ask for, outside a thirty-day retention.
  const old = Date.now() - 40 * 86400000;
  app.store.run(`INSERT INTO reports(id,user_id,type,title,body,amount,lat,lng,accuracy,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    'report-old-1', rep.id, 'note', 'تقرير قديم', 'نص', 0, 31.2, 29.9, 10, old);
  const from = day(old), to = day(Date.now());
  const before = await client.get(`/api/kpis?from=${from}&to=${to}`).set(auth);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.equal(before.body.rows[0].reports, 1, 'the report is in the window before the sweep');
  assert.equal((await client.get(`/api/kpis.csv?from=${from}&to=${to}`).set(auth)).status, 200, 'the export asks for the same rows');

  app.store.cleanup(30);
  const after = await client.get(`/api/kpis?from=${from}&to=${to}`).set(auth);
  assert.equal(after.body.rows[0].reports, 0, 'a deleted report must not keep being counted from the cache');
  // The workbook runs through the same parser and the same cache; it must agree with the page.
  const workbook = await client.get(`/api/kpis.xlsx?from=${from}&to=${to}`).set(auth).buffer(true).parse(bytes);
  assert.equal(workbook.status, 200, JSON.stringify(workbook.body).slice(0, 200));
  assert.ok(Buffer.isBuffer(workbook.body) && workbook.body.length > 0, 'the workbook must be a file, not an error body');
});
