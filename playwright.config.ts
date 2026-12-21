import { defineConfig } from '@playwright/test';
import { generateKeyPairSync } from 'node:crypto';
import { resolve, dirname, basename } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { E2E_ADMIN, E2E_DB_PATH } from './e2e/fixtures';

/*
 * Real VAPID keys for the run, handed to the e2e server through the environment: the
 * dashboard's browser-push button then takes its configured path exactly as in production.
 * Minted with node's own P-256 because this config loads from the repository root and must
 * not reach into a workspace package. The encodings are the Web Push ones — a 65-byte
 * uncompressed point and the 32-byte scalar, both base64url without padding — which is what
 * setVapidDetails validates before a single notification can go out.
 * Generated per run, never written to the repository: a private key that only ever exists
 * in this process has nothing to leak.
 */
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pubJwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
const privJwk = privateKey.export({ format: 'jwk' }) as { d: string };
const vapid = {
  publicKey: Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(pubJwk.x, 'base64url'),
    Buffer.from(pubJwk.y, 'base64url'),
  ]).toString('base64url'),
  privateKey: privJwk.d,
};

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
      VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey,
    },
  },
});
