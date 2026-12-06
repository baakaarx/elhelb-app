import assert from 'node:assert/strict';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * A refused request logs one diagnostic line — which credential was tried and why it failed —
 * and it is genuinely useful. What it must not do is log one line *per request*: an expired page
 * polling every few seconds, or a scanner walking the API, wrote a line each time and buried
 * every other message in the log. The line is now written once per path per minute, with the
 * rest counted and reported as a total when the minute closes.
 *
 * The diagnostic itself has to survive: the reason (`missing` vs `rejected`), which credential
 * was offered, and the user agent are what a support call needs, and dropping them to silence
 * the noise would trade one problem for a worse one.
 */
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'authlog@test.local', adminPassword: 'Password12345!',
  loginRateLimit: { windowMs: 60000, limit: 5000 }, loginAccountLimit: 500,
});
const client = request(instance.app);
test.after(async () => instance.close());

/** Collect `console.warn` while `fn` runs, then put the real logger back. */
async function captured(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const real = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { await fn(); } finally { console.warn = real; }
  return lines;
}

test('a scanner is one line per path, not one per request', async () => {
  const lines = await captured(async () => {
    for (let n = 0; n < 120; n++) await client.get('/api/sales/invoices').set({ Authorization: 'Bearer not-a-session' });
    for (let n = 0; n < 120; n++) await client.get('/api/customers').set({ Authorization: 'Bearer not-a-session' });
  });
  assert.equal(lines.length, 2, `expected one line per path, got ${lines.length}`);
  assert.match(lines[0], /\[auth\] 401/);
  // The diagnostic still says what was tried and how it failed.
  assert.match(lines[0], /"reason":"rejected"/);
  assert.match(lines[0], /"bearer":true/);
});

test('a missing credential is distinguishable from a rejected one', async () => {
  const lines = await captured(async () => {
    await client.get('/api/kpis');
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /"reason":"missing"/);
  assert.match(lines[0], /"bearer":false/);
});

test('a valid session writes nothing', async () => {
  const login = await client.post('/api/auth/login').send({ email: 'authlog@test.local', password: 'Password12345!' });
  assert.equal(login.status, 200);
  const lines = await captured(async () => {
    const res = await client.get('/api/kpis').set({ Authorization: `Bearer ${login.body.token}` });
    assert.equal(res.status, 200);
  });
  assert.deepEqual(lines, []);
});
