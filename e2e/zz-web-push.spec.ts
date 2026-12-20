import { test, expect } from '@playwright/test';
import { E2E_ADMIN } from './fixtures';
import { submitLogin } from './helpers';

/*
 * The manager's browser channel, end to end against the real routes: playwright.config gives
 * this run a VAPID pair, the service worker is the real /sw.js served by the dashboard, and the
 * only thing replaced is the browser's push service — CI has no FCM to subscribe to, and the
 * contract under test is dashboard ↔ server, not the push network.
 */
test('المدير يفعّل إشعارات المتصفح ويعطّلها والسيرفر يحفظ الاشتراك', async ({ page, context }) => {
  await context.grantPermissions(['notifications'], { origin: 'http://127.0.0.1:5174' });
  await page.addInitScript(() => {
    let current: { endpoint: string; toJSON: () => unknown; unsubscribe: () => Promise<boolean> } | null = null;
    const subscription = {
      endpoint: 'https://push.example/e2e-desk',
      toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'A'.repeat(88), auth: 'b'.repeat(32) } }; },
      async unsubscribe() { current = null; return true; },
    };
    const pushManager = {
      async subscribe() { current = subscription; return subscription; },
      async getSubscription() { return current; },
    };
    Object.defineProperty(ServiceWorkerRegistration.prototype, 'pushManager', { configurable: true, get: () => pushManager });
  });

  // session.spec ends the shared manager session with a real logout (it deletes the row), so
  // the global-setup token is gone by the time this file's turn comes — sign in fresh, exactly
  // as the specs that run after it already do. The e2e server's login budget is built for it.
  await page.goto('/');
  await submitLogin(page, E2E_ADMIN.email, E2E_ADMIN.password);
  await expect(page.getByRole('button', { name: 'خروج' })).toBeVisible();

  // A CI retry starts from attempt one's leftovers: close whatever row the previous try stored,
  // so the first assertion sees the same «off» state a fresh manager would. page.request does
  // not carry localStorage, so the token goes the way every dashboard request sends it.
  const token = await page.evaluate(() => localStorage.getItem('mandoub.token'));
  const headers = { 'X-Mandoub-Token': token!, 'X-Mandoub-Client': 'admin' };
  const cleared = await page.request.post('/api/push/web/unsubscribe', { headers, data: {} });
  expect(cleared.status()).toBe(200);
  await page.reload();

  const enable = page.getByRole('button', { name: 'تفعيل إشعارات المتصفح' });
  const disable = page.getByRole('button', { name: 'إيقاف إشعارات المتصفح' });
  // Configured keys + secure context + supported APIs → the button exists before anyone clicks.
  await expect(enable).toBeVisible();
  await enable.click();
  // The flip only happens after the server stored the subscription: a refused or failed save
  // leaves the button on «تفعيل» under the error banner instead of pretending it worked.
  await expect(disable).toBeVisible();
  await expect(page.getByText('تعذر تفعيل إشعارات المتصفح')).toHaveCount(0);

  // And off again — the endpoint reaches the server, the row is gone, the button returns.
  await disable.click();
  await expect(enable).toBeVisible();
  await expect(page.getByText('تعذر تفعيل إشعارات المتصفح')).toHaveCount(0);
});
