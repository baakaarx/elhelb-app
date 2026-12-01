import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The smoke script against the installation it is meant for: a production server that has just
 * been created, with a manager account and nothing else. There are no buyer types, no sample
 * items and no demo customers, and docs/DEPLOY-VPS.md asks the operator to add the first buyer
 * type by hand.
 *
 * The script used to require a non-empty buyer-type list, so on that box it reported three
 * failures in a row and then failed a fourth check because the id it read was ''. It now walks
 * the documented first step — add the type, then price the item — and this test keeps it honest:
 * a fresh production box must pass every check, without a seeded row to lean on.
 */
const root = fileURLToPath(new URL('../..', import.meta.url));
const hasBuild = existsSync(join(root, 'server/dist/index.js'));
const port = 3200 + Math.floor(Math.random() * 300);
const email = 'fresh-smoke@test.local';
const password = 'AdminPassword123!';

test('the smoke script passes on a brand-new production installation with no seeded data', {
  skip: !hasBuild ? 'run `npm run build -w @mandoub/server` first' : false,
  timeout: 180_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'elhelp-fresh-smoke-'));
  const dbPath = join(dir, 'fresh.db');
  const server = spawn(process.execPath, [join(root, 'server/dist/index.js')], {
    cwd: root,
    env: { ...process.env, NODE_ENV: 'production', DB_PATH: dbPath, PORT: String(port), ADMIN_EMAIL: email, ADMIN_PASSWORD: password, TIMEZONE: 'Africa/Cairo' },
    stdio: 'pipe',
  });
  let log = '';
  server.stdout.on('data', chunk => { log += String(chunk); });
  server.stderr.on('data', chunk => { log += String(chunk); });
  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (server.exitCode !== null) break;
      try {
        const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
        if (response.ok && (await response.json()).ok === true) { ready = true; break; }
      } catch { /* still starting */ }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    assert.ok(ready, `the test server did not become healthy:\n${log.slice(-2000)}`);
    const smoke = spawnSync(process.execPath, [join(root, 'scripts/smoke.mjs')], {
      cwd: root,
      env: { ...process.env, BASE: base, ADMIN_EMAIL: email, ADMIN_PASSWORD: password, SMOKE_DISPOSABLE_DATABASE: '1' },
      encoding: 'utf8',
      timeout: 150_000,
    });
    const output = `${smoke.stdout ?? ''}\n${smoke.stderr ?? ''}`;
    assert.equal(smoke.status, 0, `smoke failed on a fresh install:\n${output.slice(-4000)}`);
    assert.match(output, /checks passed/, 'the summary line is how an operator reads the result');
    // The check this test exists for: a period the office has not reached yet must be refused by
    // the server, not answered with a zeroed register. It is invisible on a box that already has
    // data unless the route itself refuses it.
    assert.match(output, /ok   a period that has not started is refused, not answered with zeros/,
      `the fresh-install check did not pass:\n${output.slice(-3000)}`);
    assert.doesNotMatch(output, /FAIL /, `no check may fail on an empty production database:\n${output.slice(-4000)}`);
  } finally {
    server.kill('SIGTERM');
    await new Promise(resolve => { server.once('exit', resolve); setTimeout(resolve, 5000); });
    rmSync(dir, { recursive: true, force: true });
  }
});
