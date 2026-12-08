import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

/**
 * What the operator actually receives.
 *
 * Every other test in this repository runs against source: `createApp` builds the API in-process,
 * and the browser suite drives the dashboard through Vite's development server. Neither opens
 * `dashboard/dist` or `mobile/dist` — the two directories that are copied to the server and served
 * to real people. A build can therefore be green in every test and still hand the office a white
 * screen: a missing font, a hashed bundle the HTML still points at, an asset path that resolves to
 * the SPA shell instead of a 404.
 *
 * This file opens the artifacts. It does not need a browser and it does not need the server to be
 * running: it reads the files the build produced and checks the promises the HTML makes about
 * them. It runs wherever `npm test` runs, and it skips only when the artifacts were never built —
 * with a message that says so, rather than passing silently.
 */
const root = fileURLToPath(new URL('../..', import.meta.url));
const dashboard = `${root}dashboard/dist`;
const engineer = `${root}mobile/dist`;

const built = existsSync(`${dashboard}/index.html`) && existsSync(`${engineer}/index.html`);
/*
 * On CI the artifacts must exist: the workflow builds before it tests, so «not built» there is a
 * broken pipeline, and a suite that quietly skipped the eleven tests that open what the office
 * receives would report green while testing nothing. Locally the skip is right — a developer
 * running `npm test` after a source edit should not have to build first.
 */
if (process.env.CI && !built) {
  throw new Error('This run is on CI, where the build happens before the tests, but dashboard/dist or mobile/dist is missing. The delivery tests cannot be skipped there.');
}

test('the delivered artifacts exist', { skip: built ? false : 'run `npm run build` first — this is the check the build exists for' }, () => {
  assert.ok(existsSync(`${dashboard}/index.html`), 'dashboard/dist/index.html is missing');
  assert.ok(existsSync(`${engineer}/index.html`), 'mobile/dist/index.html is missing');
});

/** Every `src`/`href` the HTML asks for, as the server would receive it. */
function referencedFiles(html: string): string[] {
  const found = new Set<string>();
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const path = match[1];
    if (/^https?:|^data:|^#/.test(path)) continue;
    found.add(path.split('?')[0]);
  }
  return [...found];
}

/** A resolved path under a build directory, or null when it escapes it. */
function under(base: string, path: string): string | null {
  const clean = path.replace(/^\/+/, '');
  if (clean.includes('..')) return null;
  return `${base}/${clean}`;
}

test('every file the dashboard HTML names is in the build', { skip: built ? false : 'the build has not been run' }, () => {
  /*
   * The fonts are `preload`ed and the icon is a `<link rel=icon>`; a missing one is not a broken
   * page, it is a missing font and a broken tab icon — the kind of thing that gets reported as
   * «the dashboard looks wrong» a week after delivery with nothing in the log to explain it.
   */
  const html = readFileSync(`${dashboard}/index.html`, 'utf8');
  const missing = referencedFiles(html)
    .map(path => ({ path, resolved: under(dashboard, path) }))
    .filter(entry => !entry.resolved || !existsSync(entry.resolved))
    .map(entry => entry.path);
  assert.deepEqual(missing, [], `the dashboard HTML points at files the build did not produce: ${missing.join(', ')}`);
});

test('every file the engineer HTML names is in the build', { skip: built ? false : 'the build has not been run' }, () => {
  /*
   * The engineer export is served under `/app`, and its HTML says so: `<link href="/app/favicon.ico">`
   * and `<script src="/app/_expo/static/js/web/index-….js">`. The `/app` prefix is the mount point, not
   * a directory in the build — it has to be stripped before looking on disk, or this test reports a
   * missing file that is present and the finding is thrown away as a bad test.
   */
  const html = readFileSync(`${engineer}/index.html`, 'utf8');
  const missing = referencedFiles(html)
    .map(path => ({ path, resolved: under(engineer, path.replace(/^\/app\//, '/')) }))
    .filter(entry => !entry.resolved || !existsSync(entry.resolved))
    .map(entry => entry.path);
  assert.deepEqual(missing, [], `the engineer HTML points at files the build did not produce: ${missing.join(', ')}`);
});

test('the dashboard ships the fonts it sets in RTL', { skip: built ? false : 'the build has not been run' }, () => {
  /*
   * A copy step, not a bundler step: `scripts/copy-fonts.mjs` puts the Naskh faces under
   * `dist/fonts/`. If that script is ever dropped from `npm run build`, every screen renders in
   * the system font and the Arabic looks like a different product — with nothing failing.
   */
  for (const face of ['NotoNaskhArabic-400.ttf', 'NotoNaskhArabic-700.ttf']) {
    const path = `${dashboard}/fonts/${face}`;
    assert.ok(existsSync(path), `${face} is missing from the build`);
    assert.ok(statSync(path).size > 50_000, `${face} is ${statSync(path).size} bytes — a truncated font`);
  }
});

test('the dashboard bundle is a bundle, not a placeholder', { skip: built ? false : 'the build has not been run' }, () => {
  /*
   * A build that silently emitted nothing usable is the failure this whole file exists for. The
   * thresholds are deliberately low — this is «is there a program here», not a size budget.
   */
  const html = readFileSync(`${dashboard}/index.html`, 'utf8');
  const script = html.match(/<script[^>]+src="([^"]+)"/)?.[1];
  assert.ok(script, 'the dashboard HTML has no script tag — it would render nothing');
  assert.ok(script.startsWith('/assets/'), `the script is not a hashed build asset: ${script}`);
  const js = `${dashboard}${script}`;
  assert.ok(existsSync(js), `the built script is missing: ${js}`);
  assert.ok(statSync(js).size > 100_000, `the bundle is ${statSync(js).size} bytes — too small to be the dashboard`);
  // React's production build is what ships; the development build is three times the size and
  // carries warnings that should never reach the office.
  const source = readFileSync(js, 'utf8').slice(0, 200_000);
  assert.ok(!source.includes('react-dom.development'), 'the dashboard was built in development mode');
});

/**
 * The served behaviour, not just the files on disk.
 *
 * A build can contain every file and still serve them wrongly — the SPA fallback answering a
 * missing bundle with HTML is exactly that, and it was live in `v1.1.1` until this round. These
 * tests mount the built directory the way `server/src/index.ts` does and drive it over HTTP, so
 * the assertion is on the response a browser would receive.
 */
import express from 'express';
import request from 'supertest';
import { mountWebClients } from '../src/web-clients.js';

const served = express();
// The same call `server/src/index.ts` makes, so a mistake in the order of the mounts is a test
// failure here rather than a dead `/app` on the delivered server.
mountWebClients(served, { dashboard, engineer });

test('a route gets the dashboard shell', { skip: built ? false : 'the build has not been run' }, async () => {
  for (const route of ['/', '/dashboard', '/customers', '/sales/123']) {
    const response = await request(served).get(route);
    assert.equal(response.status, 200, `${route} did not answer`);
    assert.match(response.headers['content-type'] ?? '', /text\/html/, `${route} answered with something other than the shell`);
    assert.match(response.text, /<div id="root">/, `${route} answered HTML that is not the dashboard`);
  }
});

test('a missing asset is a 404, never the shell', { skip: built ? false : 'the build has not been run' }, async () => {
  /*
   * This is the defect that would have been found by the office rather than by us: a browser with
   * `index-OLD.js` in its cache asks for it after a deploy, gets `200 text/html`, hands HTML to a
   * script tag, and shows a white screen. The status and the content type are both the assertion —
   * a 404 that still answers HTML would confuse a different client.
   */
  for (const asset of ['/assets/index-OLD.js', '/assets/missing.css', '/favicon-missing.png', '/_expo/static/js/web/nope.js']) {
    const response = await request(served).get(asset);
    assert.equal(response.status, 404, `${asset} did not 404 — a stale bundle would run as HTML`);
    assert.match(response.headers['content-type'] ?? '', /text\/plain/, `${asset} answered with ${response.headers['content-type']}`);
  }
});

test('the assets the shell names are served with the right types', { skip: built ? false : 'the build has not been run' }, async () => {
  const html = readFileSync(`${dashboard}/index.html`, 'utf8');
  const script = html.match(/<script[^>]+src="([^"]+)"/)?.[1];
  assert.ok(script);
  const js = await request(served).get(script);
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'] ?? '', /javascript/);

  const css = html.match(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/)?.[1];
  if (css) {
    const sheet = await request(served).get(css);
    assert.equal(sheet.status, 200);
    assert.match(sheet.headers['content-type'] ?? '', /text\/css/);
  }

  const font = await request(served).get('/fonts/NotoNaskhArabic-400.ttf');
  assert.equal(font.status, 200, 'the Arabic font is not served');
});

test('the engineer shell is served under /app and its assets resolve', { skip: built ? false : 'the build has not been run' }, async () => {
  const shell = await request(served).get('/app/');
  assert.equal(shell.status, 200);
  assert.match(shell.text, /<div id="root">/, 'the engineer mount answered something other than its shell');

  const deepLink = await request(served).get('/app/some/deep/route');
  assert.equal(deepLink.status, 200, 'a deep link in the engineer client did not fall back to its shell');
  assert.match(deepLink.headers['content-type'] ?? '', /text\/html/);

  const engineerHtml = readFileSync(`${engineer}/index.html`, 'utf8');
  const script = engineerHtml.match(/<script[^>]+src="([^"]+)"/)?.[1];
  assert.ok(script, 'the engineer HTML has no script tag');
  // The HTML names the mounted path (`/app/_expo/…`); the request goes to the same path.
  const bundle = await request(served).get(script);
  assert.equal(bundle.status, 200, `the engineer bundle is not served at ${script}`);
  assert.match(bundle.headers['content-type'] ?? '', /javascript/);
});

test('a missing engineer asset is a 404, not the engineer shell', { skip: built ? false : 'the build has not been run' }, async () => {
  const response = await request(served).get('/app/_expo/static/js/web/missing.js');
  assert.equal(response.status, 404);
  assert.match(response.headers['content-type'] ?? '', /text\/plain/);
});

test('the shell is never cached but hashed assets are', { skip: built ? false : 'the build has not been run' }, async () => {
  /*
   * Opposite cache rules for the two halves of one deploy. A cached shell pins a phone to the old
   * bundle hash after a release; a shell that is not cacheable but whose assets are is what makes
   * a deploy instant. Getting this backwards is invisible until someone cannot see a fix.
   */
  const shell = await request(served).get('/');
  assert.equal(shell.headers['cache-control'], 'no-store', 'the shell was cacheable');
  const asset = await request(served).get(readFileSync(`${dashboard}/index.html`, 'utf8').match(/<script[^>]+src="([^"]+)"/)![1]);
  assert.notEqual(asset.headers['cache-control'], 'no-store', 'a hashed asset was marked uncacheable');
});
