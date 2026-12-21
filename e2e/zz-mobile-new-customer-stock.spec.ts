import { test, expect } from '@playwright/test';
import { E2E_API, E2E_REPS, E2E_REP_PASSWORD } from './fixtures';

/*
 * The two field changes of v1.1.3, driven on the real app against the real routes: the customer
 * sheet writes a row born assigned to its maker, and the stock tab reads the shelf live. The
 * name carries the clock so a CI retry creates its own row instead of tripping the duplicate
 * guard on attempt one's leftover.
 */
test('المهندس يضيف عميله من التطبيق ويرى المخزن لايف من السيرفر', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 850 });
  await page.goto(`${E2E_API}/app/`);
  await page.getByPlaceholder('rep@company.com').fill(E2E_REPS[0].email);
  await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);
  await page.getByRole('button', { name: 'دخول', exact: true }).click();
  await expect(page.getByRole('button', { name: 'تسجيل طلبية' })).toBeVisible();

  // The customer he brings: saved through the sheet, confirmed in words, and standing in his
  // own list — the row the office's «المهندس» column will read.
  const name = `مزرعة تجربة ${Date.now()}`;
  await page.getByRole('tab', { name: 'عملائي' }).click();
  await page.getByRole('button', { name: '+ عميل جديد' }).click();
  await page.getByPlaceholder('مثال: مزرعة النور').fill(name);
  await page.getByRole('button', { name: 'حفظ العميل' }).click();
  await expect(page.getByText(`اتضاف «${name}» لقائمتك ومتسجّل باسمك عند المكتب.`)).toBeVisible();
  await expect(page.getByText(name, { exact: true })).toBeVisible();

  // The shelf: warehouse.spec left three bags of its test item on it, so this reads the same
  // live number the office screens show — not a cached copy.
  await page.getByRole('tab', { name: 'المخزن' }).click();
  await expect(page.getByText('آخر قراءة:')).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('صنف تجريبي للمخزون')).toBeVisible();

  const reloaded = page.waitForResponse(r => r.url().includes('/api/warehouse/available') && r.request().method() === 'GET');
  await page.getByRole('button', { name: 'تحديث من السيرفر' }).click();
  expect((await reloaded).status()).toBe(200);
  await expect(page.getByText(/تعذر تحميل المخزن/)).toHaveCount(0);
});
