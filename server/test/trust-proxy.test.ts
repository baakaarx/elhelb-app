import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { readTrustProxy } from '../src/config.js';

/**
 * A forwarding header is only believable from the proxy.
 *
 * The server listens on 0.0.0.0. If the port is ever reachable without going through the proxy — a
 * Docker publish that is too wide, a firewall rule that slipped — then whatever `X-Forwarded-For` the
 * client sends becomes `req.ip`. That skips the per-IP login limit by rotating a fake address on every
 * attempt, and it forges the address in the audit log.
 *
 * `loopback` is the safe default: the header is believed only when the request came from the local
 * proxy, which is exactly the Caddy-on-the-same-host deployment. `1` — one hop, trusted from anyone —
 * is what made the forged header work, and these tests fail on it.
 */
function nonLoopbackAddress(): string | undefined {
  const all = Object.values(networkInterfaces()).flat().filter(Boolean) as Array<{ address: string; family: string; internal: boolean }>;
  return all.find(entry => !entry.internal && entry.family === 'IPv4')?.address;
}
const outside = nonLoopbackAddress();

function appOn(trustProxy: unknown) {
  return createApp({
    dbPath: ':memory:', production: true, timezone: 'Africa/Cairo',
    adminEmail: 'office@test.local', adminPassword: 'AdminPassword123!', allowedOrigins: [],
    // A limit of one makes «did the forged header start a new bucket» visible immediately.
    loginRateLimit: { windowMs: 60_000, limit: 1 }, loginAccountLimit: 1_000,
    trustProxy: trustProxy as never,
  });
}

/** Drive the login route from an address that is not the local proxy. */
async function attemptsFromOutside(trustProxy: unknown): Promise<number[]> {
  const instance = appOn(trustProxy);
  const server = instance.httpServer.listen(0, '0.0.0.0');
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    const statuses: number[] = [];
    for (const forged of ['203.0.113.7', '198.51.100.9', '192.0.2.5']) {
      const response = await fetch(`http://${outside}:${port}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': forged },
        body: JSON.stringify({ email: 'nobody@test.local', password: 'WrongPassword123!' }),
      });
      statuses.push(response.status);
    }
    return statuses;
  } finally {
    await instance.close();
  }
}

test('a forged forwarding header buys no extra login attempts', async t => {
  if (!outside) { t.skip('this machine has no non-loopback IPv4 address to connect from'); return; }
  const statuses = await attemptsFromOutside(readTrustProxy(undefined, true));
  assert.equal(statuses[0], 401, `the first attempt reached the password check (${statuses.join(',')})`);
  // With one address per forged header, every attempt is granted and answers 401. They must all land
  // in the one bucket the real connection address defines.
  assert.ok(statuses.slice(1).every(status => status === 429),
    `forged addresses bought extra attempts: ${statuses.join(',')}`);
});

test('one hop is what lets the forged header through, so it is not the default', async t => {
  if (!outside) { t.skip('no non-loopback address to connect from'); return; }
  const statuses = await attemptsFromOutside(1);
  // This is the defect stated as a test: with `1`, three forged addresses were three callers.
  assert.equal(statuses[0], 401);
  assert.ok(statuses.slice(1).every(status => status === 401),
    `expected the forged headers to be believed under trust proxy 1, got ${statuses.join(',')}`);
});

test('the resolved default is loopback, and an operator can still opt in', () => {
  assert.equal(readTrustProxy(undefined, true), 'loopback');
  assert.equal(readTrustProxy(undefined, false), false);
  assert.equal(readTrustProxy('1', true), 1);
  assert.equal(readTrustProxy('true', true), true);
  assert.equal(readTrustProxy('false', true), false);
});
