import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { setKeySource } from '../src/oauth.js';

/**
 * An ID token may be exchanged for a session exactly once.
 *
 * Before this, the same verified token could be replayed for as long as it lived — about an hour —
 * and every replay minted a session with its own fresh expiry. An operator revoking sessions watched
 * them come back, and the audit log showed a legitimate-looking sign-in each time.
 *
 * The token here is really signed: the test installs its own keypair through `setKeySource`, the seam
 * the provider's published keys normally come through, so the route runs end to end rather than being
 * stubbed at the seam it is being tested at.
 */
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { n, e } = publicKey.export({ format: 'jwk' }) as { n: string; e: string };
const KID = 'test-key-1';
setKeySource(async () => [{ kty: 'RSA', kid: KID, n, e }]);

const AUDIENCE = 'test-client-id.apps.googleusercontent.com';
const instance = createApp({
  dbPath: ':memory:', production: false, timezone: 'Africa/Cairo',
  adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
  oauthGoogleClientIds: [AUDIENCE],
});
test.after(async () => { setKeySource(null); await instance.close(); });
const client = request(instance.app);
const { store } = instance;

const EMAIL = 'rep-oauth@test.local';
store.run('INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES (?,?,?,?,?,?)',
  randomUUID(), 'مهندس أوبث', EMAIL, hashPassword('RepPassword123!'), 'rep', Date.now());

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** A Google-shaped ID token, signed with the key the test told the server to trust. */
function idToken(subject = 'google-subject-1', issuedAt = Math.floor(Date.now() / 1000)): string {
  const header = b64({ alg: 'RS256', kid: KID, typ: 'JWT' });
  const payload = b64({
    iss: 'https://accounts.google.com', aud: AUDIENCE, sub: subject,
    // Two sign-ins in the same second would otherwise produce byte-identical tokens — Google puts a
    // unique `jti` in every real token for exactly this reason, and the test does the same.
    jti: randomUUID(),
    email: EMAIL, email_verified: true, iat: issuedAt, exp: issuedAt + 3600,
  });
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKey).toString('base64url')}`;
}

test('a verified token signs in once and is refused the second time', async () => {
  const token = idToken();
  const first = await client.post('/api/auth/oauth').send({ provider: 'google', idToken: token });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.ok(first.body.token, 'a session was issued');
  const sessionsAfterFirst = Number(store.get('SELECT COUNT(*) AS c FROM sessions WHERE user_id=(SELECT id FROM users WHERE email=?)', EMAIL)?.c);
  assert.equal(sessionsAfterFirst, 1);

  // The same token, unchanged and still inside its hour.
  const replay = await client.post('/api/auth/oauth').send({ provider: 'google', idToken: token });
  assert.equal(replay.status, 409);
  assert.equal(replay.body.code, 'OAUTH_TOKEN_REUSED');
  const sessionsAfterReplay = Number(store.get('SELECT COUNT(*) AS c FROM sessions WHERE user_id=(SELECT id FROM users WHERE email=?)', EMAIL)?.c);
  assert.equal(sessionsAfterReplay, 1, 'the replay minted no second session');
});

test('a fresh token from the same account still signs in', async () => {
  // The rule is «one session per token», not «one session per person».
  const second = await client.post('/api/auth/oauth').send({ provider: 'google', idToken: idToken() });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.ok(second.body.token);
});

test('a token whose signature does not match is refused before any of this matters', async () => {
  const header = b64({ alg: 'RS256', kid: KID, typ: 'JWT' });
  const payload = b64({ iss: 'https://accounts.google.com', aud: AUDIENCE, sub: 'x', email: EMAIL, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 });
  const forged = `${header}.${payload}.${Buffer.from('not-a-signature').toString('base64url')}`;
  const refused = await client.post('/api/auth/oauth').send({ provider: 'google', idToken: forged });
  assert.equal(refused.status, 401);
  assert.equal(refused.body.code, 'OAUTH_INVALID_TOKEN');
});

test('the retention sweep forgets spent tokens once they could not be valid anyway', async () => {
  const stale = randomUUID();
  store.run("INSERT INTO oauth_consumed_tokens_v1(token_digest,provider,user_id,issued_at,consumed_at) VALUES(?,?,?,?,?)",
    stale, 'apple', 'someone', Date.now() - 5 * 86_400_000, Date.now());
  store.cleanup(30);
  assert.equal(store.get('SELECT 1 AS x FROM oauth_consumed_tokens_v1 WHERE token_digest=?', stale), undefined, 'a five-day-old token is forgotten');
});

test('two simultaneous requests with the same token issue exactly one session', async () => {
  // The replay rule used to be a SELECT followed by `INSERT OR IGNORE`. Both requests could read
  // «unused» before either insert landed, both were handed a session, and `OR IGNORE` hid the
  // collision — the loser saw success for a write that changed nothing. Firing them together is
  // the only way to catch that: one at a time, the SELECT always sees the previous insert.
  // The email is already linked to `google-subject-1` by the first test, so the parallel pair must
  // present that subject — a new one is refused as ACCOUNT_LINKED before the token is even claimed,
  // which would make this test pass for the wrong reason.
  const token = idToken();
  const before = Number(store.get('SELECT COUNT(*) AS c FROM sessions WHERE user_id=(SELECT id FROM users WHERE email=?)', EMAIL)?.c);
  const [a, b] = await Promise.all([
    client.post('/api/auth/oauth').send({ provider: 'google', idToken: token }),
    client.post('/api/auth/oauth').send({ provider: 'google', idToken: token }),
  ]);

  const accepted = [a, b].filter(r => r.status === 200);
  const refused = [a, b].filter(r => r.status === 409);
  assert.equal(accepted.length, 1, `exactly one sign-in won: ${a.status}/${b.status}`);
  assert.equal(refused.length, 1, 'the loser is told the token was used, not handed a session');
  assert.equal(refused[0].body.code, 'OAUTH_TOKEN_REUSED');

  const after = Number(store.get('SELECT COUNT(*) AS c FROM sessions WHERE user_id=(SELECT id FROM users WHERE email=?)', EMAIL)?.c);
  assert.equal(after - before, 1, 'one token, one session');
  assert.equal(Number(store.get('SELECT COUNT(*) AS c FROM oauth_consumed_tokens_v1 WHERE user_id=(SELECT id FROM users WHERE email=?)', EMAIL)?.c) >= 1, true);
});
