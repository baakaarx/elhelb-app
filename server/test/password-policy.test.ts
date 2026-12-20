import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

/**
 * The password rule has one owner, and the screens quote it from there.
 *
 * «حسابات المكتب» already asked `GET /api/staff` for the minimum length. The other four places a
 * password is chosen — creating an engineer, resetting one, the engineer's own settings screen, and
 * the manager's own password panel — each carried their own literal: 10, 10, 10 and 12. They
 * happened to match `MIN_REP_PASSWORD_LENGTH` and `MIN_ADMIN_PASSWORD_LENGTH`, so nothing looked
 * broken, and a deployment that changed either number would have left screens telling people a
 * rule the server no longer applied.
 *
 * The rule now travels on `/api/auth/me`, which every screen already calls for the session: the
 * length that applies to *this* caller, plus both thresholds for the screens that manage other
 * accounts. These assertions pin the two properties the screens rely on — that the published
 * number is the one enforced, and that it differs by role.
 */

function setup() {
  const app = createApp({
    dbPath: join(mkdtempSync(join(tmpdir(), 'password-policy-')), 'app.db'),
    production: false,
    timezone: 'Africa/Cairo',
    adminEmail: 'policy@test.local',
    adminPassword: 'PolicyAdminPassword123!',
    apiRateLimit: { windowMs: 60_000, limit: 100_000 },
    loginRateLimit: { windowMs: 60_000, limit: 100_000 },
  });
  return { app, client: request(app.app) };
}

test('the published policy is the rule the server enforces, for a manager and for an engineer', async () => {
  const { app, client } = setup();
  try {
    const adminLogin = await client.post('/api/auth/login').send({ email: 'policy@test.local', password: 'PolicyAdminPassword123!' });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.body.token as string;
    const adminAuth = { Authorization: `Bearer ${adminToken}` };

    const created = await client.post('/api/reps').set(adminAuth).send({
      name: 'مهندس سياسة', email: 'policy-rep@test.local', password: 'RepPassword123!', region: 'الإسكندرية',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));

    const repLogin = await client.post('/api/auth/login').send({ email: 'policy-rep@test.local', password: 'RepPassword123!' });
    assert.equal(repLogin.status, 200);
    const repAuth = { Authorization: `Bearer ${repLogin.body.token as string}`, 'X-Mandoub-Client': 'rep' };

    const adminMe = await client.get('/api/auth/me').set(adminAuth);
    const repMe = await client.get('/api/auth/me').set(repAuth);
    assert.equal(adminMe.status, 200);
    assert.equal(repMe.status, 200);

    const adminPolicy = adminMe.body.passwordPolicy;
    const repPolicy = repMe.body.passwordPolicy;
    assert.ok(adminPolicy && repPolicy, 'both sessions must carry a policy');
    for (const policy of [adminPolicy, repPolicy]) {
      assert.ok(Number.isInteger(policy.minimumLength), 'minimumLength must be an integer');
      assert.ok(Number.isInteger(policy.adminMinimumLength));
      assert.ok(Number.isInteger(policy.repMinimumLength));
    }
    // A manager is held to a longer password than an engineer; the screen shows the one that applies.
    assert.ok(adminPolicy.adminMinimumLength > repPolicy.repMinimumLength);
    assert.equal(adminPolicy.minimumLength, adminPolicy.adminMinimumLength);
    assert.equal(repPolicy.minimumLength, repPolicy.repMinimumLength);

    // One character under the published manager minimum must be refused — the number the screen
    // printed is the number the server applies, not a decoration.
    const under = 'x'.repeat(adminPolicy.minimumLength - 1);
    const short = await client.post('/api/me/password').set(adminAuth)
      .send({ currentPassword: 'PolicyAdminPassword123!', newPassword: under });
    assert.equal(short.status, 400);
    assert.equal(short.body.code, 'PASSWORD_TOO_SHORT');

    // The engineer minimum is accepted at exactly its published length.
    const exact = 'y'.repeat(repPolicy.minimumLength);
    const accepted = await client.post('/api/me/password').set(repAuth)
      .send({ currentPassword: 'RepPassword123!', newPassword: exact });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));

    // ...and refused one character below it.
    const rejected = await client.post('/api/me/password').set(repAuth)
      .send({ currentPassword: exact, newPassword: 'z'.repeat(repPolicy.minimumLength - 1) });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'PASSWORD_TOO_SHORT');
  } finally {
    await app.close();
  }
});
