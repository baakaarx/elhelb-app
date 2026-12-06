import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';

/**
 * The versions two advisories named must never come back.
 *
 * `ws` before 8.23.0 (GHSA-37g9-w4hg-h9qr) and `engine.io` before 6.6.13
 * (GHSA-c8pq-854x-25q2) both allow memory exhaustion through the socket layer — and this server
 * runs socket.io live, so the vulnerable code is on the request path, not in a build tool.
 * The fix is an `overrides` entry; the failure mode being guarded here is a transitive bump that
 * quietly reinstalls the old one, which no test in the suite would otherwise notice.
 */
const root = join(import.meta.dirname, '..', '..');
const require_ = createRequire(join(root, 'package.json'));

/**
 * Read the version the server actually loads — by resolving the package's own entry point and
 * walking up to its manifest, not by asking for `name/package.json`. `engine.io` publishes an
 * `exports` map without that subpath, so the obvious lookup reports "not installed" for a
 * package that is very much installed, and the test would pass for the wrong reason.
 */
function installed(name: string): string | null {
  try {
    let dir = dirname(require_.resolve(name));
    while (dir !== dirname(dir)) {
      const manifest = join(dir, 'package.json');
      if (existsSync(manifest)) {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string; version?: string };
        if (parsed.name === name && parsed.version) return parsed.version;
      }
      dir = dirname(dir);
    }
    return null;
  } catch { return null; }
}

/** Compare `a.b.c` numerically: `8.10.0` is newer than `8.9.0`, which string order gets wrong. */
function atLeast(version: string, minimum: string): boolean {
  const a = version.split('.').map(Number), b = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) > (b[i] ?? 0)) return true;
    if ((a[i] ?? 0) < (b[i] ?? 0)) return false;
  }
  return true;
}

test('the server socket layer is past both memory-exhaustion advisories', () => {
  for (const [name, minimum, advisory] of [['ws', '8.23.0', 'GHSA-37g9-w4hg-h9qr'], ['engine.io', '6.6.13', 'GHSA-c8pq-854x-25q2']] as const) {
    const version = installed(name);
    assert.ok(version, `${name} must be installed`);
    assert.ok(atLeast(version, minimum), `${name}@${version} is inside ${advisory} (needs >= ${minimum})`);
  }
});

test('the overrides that hold them there are pinned in the root manifest', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    overrides?: Record<string, unknown>;
  };
  const overrides = manifest.overrides ?? {};
  assert.ok(overrides.ws, 'ws must be overridden — a transitive bump otherwise reinstalls the advisory');
  assert.ok(overrides['engine.io'], 'engine.io must be overridden');
  // A bare version would freeze the package at that patch; `^` lets security patches through.
  for (const name of ['ws', 'engine.io']) {
    assert.match(String(overrides[name]), /^\^/, `${name} override must allow patch bumps`);
  }
});
