import assert from 'node:assert/strict';
import test from 'node:test';
import { canUseOfflineSession, isOfflineSessionExpired, offlineSessionRemainingMs } from '../../mobile/src/offlineSessionPolicy.js';

const session = {
  token: 'session-token',
  bootId: 'boot-a',
  expiresAtMonotonicMs: 90_000,
  expiresAt: Number.MAX_SAFE_INTEGER,
};

test('offline expiry follows same-boot monotonic time, not the device wall clock', () => {
  const bootInfo = { id: 'boot-a', elapsedMs: 45_000 };
  assert.equal(offlineSessionRemainingMs(session, session.token, bootInfo), 45_000);
  assert.equal(canUseOfflineSession(session, session.token, bootInfo), true);
  assert.equal(canUseOfflineSession(session, session.token, { id: 'boot-a', elapsedMs: 90_000 }), false);
  assert.equal(isOfflineSessionExpired(session, { id: 'boot-a', elapsedMs: 90_000 }), true);
});

test('a reboot or unavailable platform clock requires online verification without declaring expiry', () => {
  assert.equal(canUseOfflineSession(session, session.token, { id: 'boot-b', elapsedMs: 1_000 }), false);
  assert.equal(isOfflineSessionExpired(session, { id: 'boot-b', elapsedMs: 1_000 }), false);
  assert.equal(canUseOfflineSession(session, session.token, null), false);
  assert.equal(isOfflineSessionExpired(session, null), false);
  assert.equal(canUseOfflineSession({ ...session, bootId: null }, session.token, { id: 'boot-a', elapsedMs: 1_000 }), false);
});

test('offline access remains bound to its token', () => {
  assert.equal(canUseOfflineSession(session, 'another-token', { id: 'boot-a', elapsedMs: 1_000 }), false);
});
