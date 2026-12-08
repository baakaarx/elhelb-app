#!/usr/bin/env node
/**
 * One command: build, serve the artifacts, open them in a browser.
 *
 *   npm run test:delivery
 *
 * This is the check a developer runs before saying «it is ready to deliver». It builds from the
 * current source, starts a server that mounts only the built directories (`delivery-server.ts`),
 * and drives the real bundle in Chromium. Then it stops the server and deletes its database.
 *
 * It is separate from `npm run test:e2e` because it asks a different question. The e2e suite asks
 * «does the product behave correctly», against Vite; this asks «does what we hand over open», and
 * it is cheap — one build, a handful of page loads, no seeding.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
const step = message => console.log(`\n▸ ${message}`);

function fail(message, hint) {
  console.error(`\n✖ ${message}`);
  if (hint) console.error(`  ${hint}`);
  process.exit(1);
}

/** A port nothing is listening on, so two runs cannot collide. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

step('Building server, dashboard and engineer export');
const build = spawnSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
if (build.status !== 0) fail('The build failed.', 'The browser check would test a stale artifact, so it stops here.');
for (const artifact of ['server/dist/index.js', 'dashboard/dist/index.html', 'mobile/dist/index.html']) {
  if (!existsSync(join(root, artifact))) fail(`The build reported success but ${artifact} is missing.`);
}

const workDir = mkdtempSync(join(tmpdir(), 'elhelp-delivery-'));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
step(`Serving the artifacts on ${base}`);

const server = spawn(process.execPath, ['--import', 'tsx', join(root, 'scripts/delivery-server.ts')], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    NODE_ENV: 'development',
    DB_PATH: join(workDir, 'delivery.db'),
    PORT: String(port),
    HOST: '127.0.0.1',
    ADMIN_EMAIL: 'delivery@check.local',
    ADMIN_PASSWORD: 'DeliveryCheck1234!',
    INCIDENT_LOG: join(workDir, 'incidents.log'),
  },
  shell: process.platform === 'win32',
});
const serverLog = [];
server.stdout.on('data', chunk => serverLog.push(String(chunk)));
server.stderr.on('data', chunk => serverLog.push(String(chunk)));

function stop() {
  if (!server.killed) server.kill('SIGTERM');
  rmSync(workDir, { recursive: true, force: true });
}
process.on('exit', stop);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stop(); process.exit(130); });

/** Wait for the server to answer, or say what it printed instead of waiting forever. */
const deadline = Date.now() + 60000;
let healthy = false;
while (Date.now() < deadline) {
  if (server.exitCode !== null) break;
  try {
    const response = await fetch(`${base}/api/health`);
    if (response.ok) { healthy = true; break; }
  } catch { /* not listening yet */ }
  await new Promise(resolve => setTimeout(resolve, 250));
}
if (!healthy) {
  stop();
  fail('The delivery server never answered /api/health.', serverLog.join('').trim() || 'It printed nothing.');
}

step('Opening the built dashboard in Chromium');
const run = spawnSync(
  'npx',
  ['playwright', 'test', '--config', 'playwright.delivery.config.ts'],
  { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32', encoding: 'utf8', env: { ...process.env, DELIVERY_BASE_URL: base, DELIVERY_RUN: '1' } },
);
const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
process.stdout.write(output);

const failed = run.status !== 0;
/*
 * A missing browser is not a broken dashboard. Reporting it as «the delivered dashboard did not
 * survive a page load» sends someone to read the bundle for a fault that is not there; the check
 * simply did not run, and that is the one outcome an operator must not mistake for a pass.
 */
if (failed && /Executable doesn't exist|playwright install/i.test(output)) {
  stop();
  fail('Chromium is not installed, so nothing was opened.', 'Run `npx playwright install chromium` and try again.');
}
const printed = serverLog.join('');
stop();
/*
 * The server log is the second half of the result. A browser that loaded the page and reported no
 * error still leaves the server saying which files it could not find — and that is the line an
 * operator would have searched for. Print it on failure, and print a warning on success if the
 * server wrote anything it did not expect.
 */
if (failed) {
  console.error('\n▸ Server output:\n' + printed.trim());
  fail('The delivered dashboard did not survive a page load.');
}
if (/ENOENT|Error:|EACCES/.test(printed)) {
  console.warn('\n▸ The server logged a problem while serving the page:\n' + printed.trim());
}
step('The artifacts open. Ready to deliver.');
