import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { totpCode } from '../src/totp.js';

/**
 * A TOTP code identifies a *time window*, not an event. It stays valid for its thirty-second step
 * and `verifyTotp` accepts the step either side, so the same six digits work for about ninety
 * seconds — long enough to read over a shoulder, long enough to replay.
 *
 * Before this, verifying and then acting were two separate steps with nothing recording that the
 * code had been spent: the same code signed in twice, and the code used to confirm enrolment could
 * then be used to sign in as well. One code, one action.
 *
 * The rule is «at or below the highest step ever accepted is spent». Both directions are tested,
 * because the two failure modes pull opposite ways: replay protection that does not lock the
 * account out of the code its phone is showing next.
 */
const ADMIN_PASSWORD = 'AdminPassword123!';

function harness() {
  const instance = createApp({
    dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
    adminEmail: 'office@test.local', adminPassword: ADMIN_PASSWORD, allowedOrigins: [],
    apiRateLimit: { windowMs: 60_000, limit: 100_000 },
  });
  return { instance, client: request(instance.app) };
}

/**
 * An admin with a factor already enabled, plus a session.
 *
 * Enrolment is confirmed with the *previous* window, which is what leaves the current one (`now`)
 * and the next (`now + 30`) unspent for the test. `verifyTotp` accepts the step either side, so a
 * code from thirty seconds ago is a legitimate confirmation.
 */
async function enrolledAdmin(
  client: ReturnType<typeof harness>['client'],
  store: any,
  tag = '',
): Promise<{ email: string; secret: string; token: string }> {
  const email = `admin${tag}-${randomUUID()}@test.local`;
  store.run(
    "INSERT INTO users(id,name,email,password_hash,role,created_at,totp_secret,totp_confirmed_at,approval_status) VALUES (?,?,?,?,?,?,?,?,?)",
    randomUUID(), 'مدير', email, hashPassword(ADMIN_PASSWORD), 'admin', Date.now(), '', null, 'approved',
  );
  const token = (await client.post('/api/auth/login').send({ email, password: ADMIN_PASSWORD })).body.token;
  const auth = { Authorization: `Bearer ${token}` };
  const secret = String((await client.post('/api/me/2fa/enable').set(auth).send({ password: ADMIN_PASSWORD })).body.secret);
  const confirmed = await client
    .post('/api/me/2fa/confirm').set(auth)
    .send({ code: totpCode(secret, Date.now() - 30_000) });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  return { email, secret, token };
}

const signIn = (client: ReturnType<typeof harness>['client'], email: string, code: string) =>
  client.post('/api/auth/login').send({ email, password: ADMIN_PASSWORD, code });

test('one code signs in once, not twice', async () => {
  const { instance, client } = harness();
  try {
    const { email, secret } = await enrolledAdmin(client, instance.store);
    const code = totpCode(secret); // the current window, unspent
    const first = await signIn(client, email, code);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.ok(first.body.token);
    // The same six digits, inside the same window. A second factor that answers twice is not a
    // second factor: whoever saw the digits gets the session the first sign-in got.
    const second = await signIn(client, email, code);
    assert.equal(second.status, 401);
    assert.equal(second.body.code, 'TOTP_REPLAYED');
    assert.equal(second.body.token, undefined, 'no session was issued');
  } finally { await instance.close(); }
});

test('the code used to confirm enrolment cannot then sign in', async () => {
  // The most likely replay of all: the code a person reads to finish setting up is still on screen.
  const { instance, client } = harness();
  try {
    const email = `admin-${randomUUID()}@test.local`;
    instance.store.run(
      "INSERT INTO users(id,name,email,password_hash,role,created_at,totp_secret,totp_confirmed_at,approval_status) VALUES (?,?,?,?,?,?,?,?,?)",
      randomUUID(), 'مدير', email, hashPassword(ADMIN_PASSWORD), 'admin', Date.now(), '', null, 'approved',
    );
    const token = (await client.post('/api/auth/login').send({ email, password: ADMIN_PASSWORD })).body.token;
    const auth = { Authorization: `Bearer ${token}` };
    const secret = String((await client.post('/api/me/2fa/enable').set(auth).send({ password: ADMIN_PASSWORD })).body.secret);
    const code = totpCode(secret);
    assert.equal((await client.post('/api/me/2fa/confirm').set(auth).send({ code })).status, 200);

    const replayed = await signIn(client, email, code);
    assert.equal(replayed.status, 401);
    assert.equal(replayed.body.code, 'TOTP_REPLAYED');
  } finally { await instance.close(); }
});

test('confirming twice with one code is refused, and the factor stays on', async () => {
  const { instance, client } = harness();
  try {
    const email = `admin-${randomUUID()}@test.local`;
    instance.store.run(
      "INSERT INTO users(id,name,email,password_hash,role,created_at,totp_secret,totp_confirmed_at,approval_status) VALUES (?,?,?,?,?,?,?,?,?)",
      randomUUID(), 'مدير', email, hashPassword(ADMIN_PASSWORD), 'admin', Date.now(), '', null, 'approved',
    );
    const token = (await client.post('/api/auth/login').send({ email, password: ADMIN_PASSWORD })).body.token;
    const auth = { Authorization: `Bearer ${token}` };
    const secret = String((await client.post('/api/me/2fa/enable').set(auth).send({ password: ADMIN_PASSWORD })).body.secret);
    const code = totpCode(secret);
    assert.equal((await client.post('/api/me/2fa/confirm').set(auth).send({ code })).status, 200);
    const again = await client.post('/api/me/2fa/confirm').set(auth).send({ code });
    assert.equal(again.status, 401);
    assert.equal(again.body.code, 'TOTP_REPLAYED');
    // Confirming the same code twice did not disturb the factor the first confirm turned on.
    assert.ok(instance.store.get('SELECT totp_confirmed_at FROM users WHERE totp_secret=?', secret)?.totp_confirmed_at);
  } finally { await instance.close(); }
});

test('the defence is not a lockout: the next window still signs in', async () => {
  // The failure that matters most — a second factor that refuses the code the phone is showing is
  // worse than one that asks twice.
  const { instance, client } = harness();
  try {
    const { email, secret } = await enrolledAdmin(client, instance.store);
    const current = await signIn(client, email, totpCode(secret));
    assert.equal(current.status, 200, JSON.stringify(current.body));
    const next = await signIn(client, email, totpCode(secret, Date.now() + 30_000));
    assert.equal(next.status, 200, JSON.stringify(next.body));
  } finally { await instance.close(); }
});

test('an older window cannot follow a newer one', async () => {
  // The other half of «at or below the highest step accepted»: a code read earlier must not become
  // usable again because a newer one has since been consumed.
  const { instance, client } = harness();
  try {
    const { email, secret } = await enrolledAdmin(client, instance.store);
    const newer = await signIn(client, email, totpCode(secret, Date.now() + 30_000));
    assert.equal(newer.status, 200, JSON.stringify(newer.body));
    const older = await signIn(client, email, totpCode(secret));
    assert.equal(older.status, 401);
    assert.equal(older.body.code, 'TOTP_REPLAYED');
  } finally { await instance.close(); }
});

test('two sign-ins sent at once with one code yield one session', async () => {
  // The compare-and-swap only helps if it is atomic. Two requests arriving together must not both
  // read a spent-ness that is not yet written; SQLite serialises the write, and this is the test
  // that would fail if the check were ever moved back outside the transaction.
  const { instance, client } = harness();
  try {
    const { email, secret } = await enrolledAdmin(client, instance.store);
    const code = totpCode(secret);
    const [first, second] = await Promise.all([signIn(client, email, code), signIn(client, email, code)]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, [200, 401], `one succeeds and one is refused, got ${statuses}`);
    const winner = first.status === 200 ? first : second;
    const loser = first.status === 200 ? second : first;
    assert.ok(winner.body.token);
    assert.equal(loser.body.code, 'TOTP_REPLAYED');
  } finally { await instance.close(); }
});
