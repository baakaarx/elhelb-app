import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const run = (script: string, args: string[] = [], env: Record<string, string> = {}, cwd = root) =>
  spawnSync(process.execPath, [script, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 });

test('old e2e reset cannot erase an explicitly supplied database or its WAL files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-reset-test-'));
  try {
    const db = join(dir, 'real.db');
    for (const suffix of ['', '-wal', '-shm']) writeFileSync(db + suffix, `important${suffix}`);
    const result = run(join(root, 'scripts/reset-e2e-db.mjs'), [], { E2E_DB_PATH: db });
    assert.notEqual(result.status, 0);
    for (const suffix of ['', '-wal', '-shm']) assert.equal(readFileSync(db + suffix, 'utf8'), `important${suffix}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Playwright runner ignores an externally supplied database and direct invocation refuses it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-runner-test-'));
  try {
    const db = join(dir, 'real.db'); writeFileSync(db, 'important');
    const result = run(join(root, 'scripts/run-e2e.mjs'), ['--list'], { E2E_DB_PATH: db });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /ignored/);
    assert.equal(readFileSync(db, 'utf8'), 'important');
    const direct = run(join(root, 'node_modules/@playwright/test/cli.js'), ['test', '--list'], { E2E_DB_PATH: db, E2E_WORK_DIR: dir });
    assert.notEqual(direct.status, 0);
    assert.equal(readFileSync(db, 'utf8'), 'important');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('smoke refuses without explicit disposable confirmation and refuses remote URLs', () => {
  const script = join(root, 'scripts/smoke.mjs');
  const base = { BASE: 'http://127.0.0.1:3114', ADMIN_EMAIL: 'x@test.invalid', ADMIN_PASSWORD: 'test', SMOKE_DISPOSABLE_DATABASE: '' };
  const unconfirmed = run(script, [], base);
  assert.notEqual(unconfirmed.status, 0);
  assert.match(unconfirmed.stderr, /Refusing smoke test/);
  const remote = run(script, [], { ...base, BASE: 'https://example.com', SMOKE_DISPOSABLE_DATABASE: '1' });
  assert.notEqual(remote.status, 0);
  assert.match(remote.stderr, /loopback/);
});

test('APK build does not overwrite existing OAuth settings or create .env when dependencies are missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-apk-test-'));
  try {
    mkdirSync(join(dir, 'scripts/lib'), { recursive: true }); mkdirSync(join(dir, 'mobile')); mkdirSync(join(dir, 'node_modules'));
    cpSync(join(root, 'scripts/build-apk.mjs'), join(dir, 'scripts/build-apk.mjs'));
    cpSync(join(root, 'scripts/lib/android.mjs'), join(dir, 'scripts/lib/android.mjs'));
    const file = join(dir, 'mobile/.env');
    const content = 'EXPO_PUBLIC_API_URL=https://old.example\nEXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID=important\n';
    writeFileSync(file, content);
    const env = { HOME: dir, JAVA_HOME: join(dir, 'missing'), ANDROID_HOME: join(dir, 'missing'), ANDROID_SDK_ROOT: join(dir, 'missing') };
    const result = run(join(dir, 'scripts/build-apk.mjs'), ['https://new.example'], env, dir);
    assert.notEqual(result.status, 0, 'fixture has no Android SDK');
    assert.equal(readFileSync(file, 'utf8'), content);
    rmSync(file);
    const again = run(join(dir, 'scripts/build-apk.mjs'), ['https://new.example'], env, dir);
    assert.notEqual(again.status, 0);
    assert.throws(() => readFileSync(file), { code: 'ENOENT' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('keystore tool passes passwords through environment rather than keytool arguments', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-keytool-test-'));
  try {
    for (const sub of ['scripts/lib', 'mobile', 'jdk/bin']) mkdirSync(join(dir, sub), { recursive: true });
    cpSync(join(root, 'scripts/create-keystore.mjs'), join(dir, 'scripts/create-keystore.mjs'));
    cpSync(join(root, 'scripts/lib/android.mjs'), join(dir, 'scripts/lib/android.mjs'));
    writeFileSync(join(dir, 'jdk/bin/java'), '', { mode: 0o755 });
    writeFileSync(join(dir, 'jdk/bin/keytool'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$ARG_LOG"\n[ "$ELHELP_KEYSTORE_PASSWORD" = "secret-test-password" ] || exit 1\n', { mode: 0o755 });
    const log = join(dir, 'args.txt');
    const result = run(join(dir, 'scripts/create-keystore.mjs'), [], { JAVA_HOME: join(dir, 'jdk'), KEYSTORE_PASSWORD: 'secret-test-password', ARG_LOG: log }, dir);
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(log, 'utf8');
    assert.match(args, /-storepass:env/);
    assert.match(args, /-keypass:env/);
    assert.doesNotMatch(args, /secret-test-password/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('APK and VPS instructions do not overwrite the entire mobile env file', () => {
  const apk = readFileSync(join(root, 'docs/BUILD-APK.md'), 'utf8');
  const vps = readFileSync(join(root, 'docs/DEPLOY-VPS.md'), 'utf8');
  for (const guide of [apk, vps]) {
    assert.doesNotMatch(guide, /(?:Set-Content\s+\.env|>\s*\.env\b)/i);
    assert.match(guide, /HTTPS/);
  }
  assert.match(apk, /\$env:EXPO_PUBLIC_API_URL/);
  assert.match(vps, /build-apk\.sh/);
});
