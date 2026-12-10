import { expect, test } from '@playwright/test';

/**
 * The browser, on the files the office receives.
 *
 * Every other spec in this directory drives the dashboard through Vite's development server.
 * That is the right tool for behaviour — Vite gives a fast rebuild and readable stack traces —
 * and it is the wrong tool for the one question delivery asks: does the built bundle, served by
 * the built server, open?
 *
 * This spec runs only when `DELIVERY_BASE_URL` names a server that is serving `dashboard/dist`
 * (`scripts/delivery-server.ts`). Without it the spec skips, so the normal suite is unchanged;
 * the delivery run sets the variable and gets a real page load of the real artifact.
 *
 * What it does not do is assert on business behaviour. Those tests exist and they run against
 * source, where a failure names the line. This one exists to catch what source tests cannot see:
 * a bundle that throws on parse, a chunk that 404s, a font that never loads, a white screen.
 */
/*
 * A strict opt-in, not a truthiness check.
 *
 * This spec runs only under `playwright.delivery.config.ts`, which sets both variables and points
 * at `scripts/delivery-server.ts`. It must never run in the normal suite: that suite's `baseURL`
 * is Vite, and a test written to prove «this is the built bundle» that loads `/@vite/client`
 * instead fails on the code that is working. The earlier version keyed only on
 * `DELIVERY_BASE_URL`, ran in the CI browser job, and reported exactly that — a red run naming a
 * dev-only client, which is the correct diagnosis of a test pointed at the wrong server.
 */
const base = process.env.DELIVERY_BASE_URL;
const inDeliveryRun = process.env.DELIVERY_RUN === '1' && Boolean(base);
/*
 * `test.skip` at file scope, not `{ skip }` in each test's options.
 *
 * The second form is `node:test`'s, and Playwright does not read it: it accepts the object, ignores
 * the key, and runs the body. A file written that way looks opted out and is not — it ran inside
 * the normal suite and read `/@vite/client` out of Vite's HTML. This was found by writing a test
 * whose body always fails and marking it `{ skip: true }`: it failed. `test.skip(condition)` in
 * file scope produces a real skip: the run reports it as `-` and it is counted as skipped, not passed.
 */
test.skip(!inDeliveryRun, 'runs only under `npm run test:delivery` (DELIVERY_RUN=1)');

/*
 * `test.use` with a `baseURL` is applied even when the test skips — and applying it cancels the
 * skip, so the test runs against whatever the outer config's `baseURL` was. That is how this file
 * ended up executing inside the normal suite and reading `/@vite/client` out of Vite's HTML: the
 * skip said «do not run», `test.use` overrode it, and the failure named a dev-only script rather
 * than the mistake. Guarding the call is what makes the skip mean «do not run».
 */
if (inDeliveryRun) test.use({ baseURL: base });

/** Every request the page made that the server refused. A single 404 is a broken deploy. */
function collectFailedRequests(page: import('@playwright/test').Page): string[] {
  const failed: string[] = [];
  page.on('response', response => {
    if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`);
  });
  return failed;
}

test('the built dashboard opens with no console error and no failed request', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('pageerror', error => errors.push(`uncaught: ${error.message}`));
  const failed = collectFailedRequests(page);

  await page.goto('/');

  // A white screen is the failure this suite exists for: the shell is present and empty.
  await expect(page.locator('#root')).toBeVisible();
  await expect(page.locator('#root')).not.toBeEmpty();
  // The sign-in screen is what an unauthenticated browser must reach. If the bundle threw, this
  // button never appears and the page stays at whatever the shell rendered.
  await expect(page.getByRole('button', { name: /دخول/ })).toBeVisible({ timeout: 20000 });

  expect(errors, `the console reported: ${errors.join(' | ')}`).toEqual([]);
  expect(failed, `the page requested files the server did not serve: ${failed.join(' | ')}`).toEqual([]);
});

test('the built dashboard renders Arabic, not empty boxes', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#root')).not.toBeEmpty();

  /*
   * The fonts are the reason the dashboard reads correctly in Arabic. A missing Naskh file does
   * not throw — the browser silently falls back, and the office reports «the letters look wrong»
   * a week later. `document.fonts.check` asks the browser what it actually resolved.
   *
   * The family is `Elhelb Naskh`, which is the name the stylesheet's `@font-face` declares — not
   * `Noto Naskh Arabic`, the font file's own name and only the second entry in the fallback list.
   * Asking for the second name would pass against a system font on a developer's machine and
   * fail on a clean runner, which says nothing about the build.
   */
  const loaded = await page.evaluate(async () => {
    await document.fonts.ready;
    return {
      naskh: document.fonts.check('16px "Elhelb Naskh"'),
      // `status` is `loaded` only for the faces the page actually fetched; a declared-but-unused
      // face is `unloaded`, and counting those would pass on a stylesheet that 404s.
      families: [...document.fonts].filter(face => face.status === 'loaded').map(face => `${face.family} ${face.weight}`),
    };
  });
  expect(loaded.families.join(', '), 'no font was loaded at all').toMatch(/Elhelb Naskh/i);
  expect(loaded.naskh, `Elhelb Naskh did not resolve; loaded: ${loaded.families.join(', ')}`).toBe(true);

  // Both weights the dashboard sets for headings and body must be present in the build.
  const faces = loaded.families.join(' ');
  expect(faces, `the 400 weight is missing; loaded: ${faces}`).toMatch(/Elhelb Naskh 400/);
  expect(faces, `the 700 weight is missing; loaded: ${faces}`).toMatch(/Elhelb Naskh 700/);
});

test('the served HTML is the built HTML, and it says so', async ({ page }) => {
  /*
   * The page must be the bundle, not a dev server's module graph. Vite in dev serves `/src/main.tsx`
   * and a client script; a build serves one hashed file under `/assets`. This asserts on the shape
   * of the delivered HTML, so a run pointed at the wrong server fails instead of passing green
   * while testing Vite.
   *
   * The HTML is read from the running server, not from `dashboard/dist`. `npm run test:delivery`
   * builds first, but the CI browser job runs `test:e2e`, which exports only the engineer client —
   * so the directory is not on that disk, and an earlier version of this test failed with ENOENT
   * while the server was serving the shell perfectly. The response the browser received is the
   * artifact under test, and it exists wherever a delivery server is running.
   */
  const response = await page.request.get('/');
  expect(response.ok()).toBe(true);
  const html = await response.text();
  const builtScript = html.match(/<script[^>]+src="([^"]+)"/)?.[1];
  expect(builtScript, 'dashboard/dist/index.html has no script tag').toBeTruthy();
  expect(builtScript).toMatch(/^\/assets\/.+-[A-Za-z0-9_-]{8}\.js$/);

  await page.goto('/');
  const scripts = await page.locator('script[src]').evaluateAll(nodes => nodes.map(node => node.getAttribute('src')));
  expect(scripts).toContain(builtScript);
  expect(scripts.some(src => src?.includes('/src/main')), 'the page is being served by Vite, not from the build').toBe(false);
});
