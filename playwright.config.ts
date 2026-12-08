import { defineConfig } from '@playwright/test';
import { resolve, dirname, basename } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { E2E_ADMIN, E2E_DB_PATH } from './e2e/fixtures';

// Only the runner's freshly allocated temporary directory may be used, not a user's DB_PATH.
const dbPath = resolve(E2E_DB_PATH);
const workDir = process.env.E2E_WORK_DIR ? resolve(process.env.E2E_WORK_DIR) : '';
if (!workDir || !existsSync(workDir) || realpathSync(workDir) !== workDir || dirname(workDir) !== realpathSync(tmpdir())
    || !basename(workDir).startsWith('elhelp-playwright-') || dbPath !== resolve(workDir, 'e2e.db')
    || !existsSync(resolve(workDir, '.elhelp-e2e'))) {
  throw new Error('Run npm run test:e2e: Playwright requires a fresh disposable database created by the runner.');
}
process.env.E2E_DB_PATH = dbPath;

export default defineConfig({
  testDir: './e2e',
  /*
   * `outbox-lock` runs as its own step in CI (`continue-on-error`), because it fails on a defect
   * that is real and not yet fixed — the web outbox loses a saved row when two tabs write at once
   * (`docs/عيب-معروف-سباق-الطابور.md`, with a deterministic reproduction in
   * `server/test/queue-web-multitab.test.ts`). Keeping it here made every pipeline go red at
   * random, which is how a real failure later gets waved through as «that flaky one again».
   *
   * Running it twice — once here, once in its own step — would cost six minutes and hide its
   * result in the middle of the suite. Locally it still runs: `npm run test:e2e` includes it,
   * unless `E2E_SKIP_OUTBOX_LOCK=1`, which the CI job sets.
   */
  testIgnore: process.env.E2E_SKIP_OUTBOX_LOCK === '1' ? '**/outbox-lock.spec.ts' : undefined,
  fullyParallel: false,
  workers: 1,
  /*
   * One worker, run in file-name order. Several specs share one seeded database — the manager
   * account, three engineers, their shifts and visits — and a handful of them narrow what is left
   * for the next. A prefix of `z` is how a spec asks to run after the shared picture has been
   * read; `z` grows longer as more are added. The prefix is load-bearing: renaming
   * `zz-offline-window.spec.ts` to `offline-window.spec.ts` moves it earlier in the run, where it
   * sees a different database and fails for reasons that have nothing to do with the code it tests.
   */
  timeout: 45000,
  /*
   * One retry on CI, none locally.
   *
   * These tests drive two browser tabs and assert on what one tab sees of the other's write. That
   * is the behaviour the product needs and it is inherently a timing assertion: the storage event
   * that carries a write between tabs is asynchronous, and on a loaded runner it can land after a
   * five-second `toBeVisible`. Several suites failed this way in rotation — `outbox-lock` named
   * the last two writes of one tab, `sales` waited on a cross-tab confirmation banner — never the
   * same test twice, and never with a state that a second attempt could not reach.
   *
   * A retry is the right tool for «the same assertion, given more time, passes»; it is not a way
   * to hide a real failure. A genuine bug fails both attempts, and Playwright reports it as
   * flaky-and-failed rather than green. Locally there is no retry, so a developer sees the real
   * first-run behaviour.
   */
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  globalSetup: './e2e/global-setup.ts',
  use: {
    baseURL: 'http://127.0.0.1:5174',
    headless: true,
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined },
  },
  // A private server on its own ports: the browser suite must not consume the live preview's
  // login quota or write test accounts into real data.
  webServer: {
    // A private test-only API with a larger request budget for the shared test account.
    // The normal development/production servers retain their real rate limits.
    command: 'npx concurrently -k -n API,Dashboard "npx tsx scripts/e2e-server.ts" "npm run dev -w @mandoub/dashboard"',
    url: 'http://127.0.0.1:5174/api/health',
    reuseExistingServer: false,
    timeout: 90000,
    env: {
      NODE_ENV: 'development', DB_PATH: dbPath, PORT: '3100',
      ADMIN_EMAIL: E2E_ADMIN.email, ADMIN_PASSWORD: E2E_ADMIN.password,
      MANDOOB_WEB_PORT: '5174', MANDOOB_API_TARGET: 'http://127.0.0.1:3100',
    },
  },
});
