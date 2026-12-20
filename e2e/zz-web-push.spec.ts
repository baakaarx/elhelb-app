import { test, expect } from '@playwright/test';
import { signInAsManager } from './helpers';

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

  await signInAsManager(page);
  // A CI retry starts from attempt one's leftovers: close whatever row the previous try stored,
  // so the first assertion sees the same «off» state a fresh manager would.
  const cleared = await page.request.post('/api/push/web/unsubscribe', { data: {} });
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
