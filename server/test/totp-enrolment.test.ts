import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { totpCode } from '../src/totp.js';

/**
 * Two-factor authentication belongs to the account, not to the server.
 *
 * The only way to have a second factor used to be setting `ADMIN_TOTP_SECRET` on the server and
 * handing the same secret to every operator — a secret everyone who reads the environment file holds,
 * and one that cannot be revoked for one person without changing it for all. It is now enrolled from
 * inside the product, and the two halves of enrolment are the point: nothing is enforced until the
 * person proves their authenticator produces the right code, because a half-configured factor that
 * locks its owner out is worse than no factor.
 */
const ADMIN_PASSWORD = 'AdminPassword123!';
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: ADMIN_PASSWORD, allowedOrigins: [],
});
test.after(async () => instance.close());
const client = request(instance.app);
const { store } = instance;
const login = async (code?: string) => client.post('/api/auth/login').send({ email: 'office@test.local', password: ADMIN_PASSWORD, ...(code ? { code } : {}) });
const token = (await login()).body.token;
const auth = { Authorization: `Bearer ${token}` };



let signedInEmail = '';

/**
 * A second administrator, enrolled, with a live session — so a test can spend a code on its own
 * account instead of eating the steps this one's clock still has in reach.
 *
 * Returns the session and the secret; `signedInEmail` is the account's address for a later login.
 */
async function enrolFreshAdmin(): Promise<{ token: string; secret: string }> {
  const email = `second-${randomUUID()}@test.local`;
  signedInEmail = email;
  store.run("INSERT INTO users(id,name,email,password_hash,role,created_at,totp_secret,totp_confirmed_at,approval_status) VALUES (?,?,?,?,?,?,?,?,?)",
    randomUUID(), 'مدير تاني', email, hashPassword(ADMIN_PASSWORD), 'admin', Date.now(), '', null, 'approved');
  const token = (await client.post('/api/auth/login').send({ email, password: ADMIN_PASSWORD })).body.token;
  const started = await client.post('/api/me/2fa/enable').set({ Authorization: `Bearer ${token}` }).send({ password: ADMIN_PASSWORD });
  const secret = String(started.body.secret);
  const confirmed = await client.post('/api/me/2fa/confirm').set({ Authorization: `Bearer ${token}` }).send({ code: totpCode(secret) });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  return { token, secret };
}

test('the account starts without a second factor and says so', async () => {
  const status = (await client.get('/api/me/2fa').set(auth)).body;
  assert.equal(status.enabled, false);
  const me = (await login()).body;
  assert.ok(me.token, 'signing in needs only the password');
});

test('asking for a secret needs the password, and enrolling does not enforce anything yet', async () => {
  const noPassword = await client.post('/api/me/2fa/enable').set(auth).send({});
  assert.equal(noPassword.status, 400);
  assert.equal(noPassword.body.code, 'PASSWORD_REQUIRED');
  const wrong = await client.post('/api/me/2fa/enable').set(auth).send({ password: 'not-it' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.code, 'WRONG_PASSWORD');

  const started = await client.post('/api/me/2fa/enable').set(auth).send({ password: ADMIN_PASSWORD });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.match(started.body.secret, /^[A-Z2-7]+$/, 'a base32 secret');
  assert.match(started.body.uri, /^otpauth:\/\/totp\//, 'and something a QR code can carry');
  assert.match(started.body.uri, new RegExp(started.body.secret));

  // Unconfirmed: the password alone still signs in. This is the difference between «set up» and
  // «locked out mid-setup».
  assert.ok((await login()).body.token);
  assert.equal((await client.get('/api/me/2fa').set(auth)).body.enabled, false);
});

test('confirming with the right code enforces it, and a wrong code does not', async () => {
  const secret = String(store.get("SELECT totp_secret FROM users WHERE role='admin'")!.totp_secret);
  const wrong = await client.post('/api/me/2fa/confirm').set(auth).send({ code: '000000' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.code, 'TOTP_INVALID');
  assert.equal((await client.get('/api/me/2fa').set(auth)).body.enabled, false, 'a failed confirm changes nothing');

  const confirmed = await client.post('/api/me/2fa/confirm').set(auth).send({ code: totpCode(secret) });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal((await client.get('/api/me/2fa').set(auth)).body.enabled, true);

  // Now the password alone is not enough, and the code is what completes the sign-in.
  const refused = await login();
  assert.equal(refused.status, 401);
  assert.equal(refused.body.code, 'TOTP_REQUIRED');
  // The next window's code, not the one just used to confirm: a code now signs in once, so reusing
  // the confirmation code would (correctly) be refused as a replay.
  const accepted = await login(totpCode(secret, Date.now() + 30_000));
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.ok(accepted.body.token);
});

test('a borrowed session cannot strip the factor without the password', async () => {
  // Its own account and its own clock: a code buys exactly one action, so a test that signs in and
  // then turns the factor off needs two steps no other test has spent.
  const { token: signedIn, secret } = await enrolFreshAdmin();

  const stripped = await client.delete('/api/me/2fa').set({ Authorization: `Bearer ${signedIn}` }).send({ password: 'not-it' });
  assert.equal(stripped.status, 403);
  assert.equal((await client.get('/api/me/2fa').set({ Authorization: `Bearer ${signedIn}` })).body.enabled, true, 'still on');

  // The right password takes it off, and the password alone signs in again.
  const off = await client.delete('/api/me/2fa').set({ Authorization: `Bearer ${signedIn}` }).send({ password: ADMIN_PASSWORD });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal((await client.get('/api/me/2fa').set({ Authorization: `Bearer ${signedIn}` })).body.enabled, false);
  const session = (await client.post('/api/auth/login').send({ email: signedInEmail, password: ADMIN_PASSWORD })).body.token;
  assert.ok(session, 'the password alone is enough again');
});

test('the installation-wide secret still protects an account that never enrolled', async () => {
  // The fallback path, for the single account that predates per-account secrets.
  const other = createApp({
    dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
    adminEmail: 'office2@test.local', adminPassword: ADMIN_PASSWORD, allowedOrigins: [],
    adminTotpSecret: 'JBSWY3DPEHPK3PXP',
  });
  try {
    const scoped = request(other.app);
    const refused = await scoped.post('/api/auth/login').send({ email: 'office2@test.local', password: ADMIN_PASSWORD });
    assert.equal(refused.status, 401);
    assert.equal(refused.body.code, 'TOTP_REQUIRED');
    const accepted = await scoped.post('/api/auth/login').send({ email: 'office2@test.local', password: ADMIN_PASSWORD, code: totpCode('JBSWY3DPEHPK3PXP') });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  } finally { await other.close(); }
});
