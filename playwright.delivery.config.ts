import { defineConfig } from '@playwright/test';

/**
 * The browser suite pointed at the delivered artifacts.
 *
 * Separate from `playwright.config.ts` on purpose. That config requires a disposable database
 * created by `scripts/run-e2e.mjs` and starts Vite; this one needs a server already serving
 * `dashboard/dist` and `mobile/dist` and nothing else. Sharing one config would mean every run
 * pays for both setups to test one of them.
 *
 * Run it with `scripts/run-delivery-check.mjs`, which builds, starts `scripts/delivery-server.ts`
 * on a free port, seeds nothing, and shuts down afterwards.
 */
const base = process.env.DELIVERY_BASE_URL;
if (!base) throw new Error('Run `npm run test:delivery`: this config requires DELIVERY_BASE_URL naming a server that serves dashboard/dist.');

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/delivery.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 60000,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: base,
    headless: true,
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined },
  },
});
