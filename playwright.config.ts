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
  fullyParallel: false,
  workers: 1,
  timeout: 45000,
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
