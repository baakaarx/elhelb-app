import test from 'node:test';
import assert from 'node:assert/strict';
import { canUseOfflineSession } from '../../mobile/src/offlineSessionPolicy.js';

test('cached access requires the same token and an unexpired server deadline', () => {
  const session = { token: 'current-token', expiresAt: 5000 };
  assert.equal(canUseOfflineSession(session, 'current-token', 4999), true);
  assert.equal(canUseOfflineSession(session, 'current-token', 5000), false);
  assert.equal(canUseOfflineSession(session, 'different-token', 4999), false);
  assert.equal(canUseOfflineSession(null, 'current-token', 4999), false);
});
