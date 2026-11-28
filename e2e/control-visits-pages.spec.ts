import { test, expect } from '@playwright/test';
import { signInAsManager } from './helpers';

test('سجل المدير يوضح العدد الكامل ويعرض الصفحة التالية والسابقة', async ({ page }) => {
  await signInAsManager(page);
  let template: Record<string, unknown> | undefined;
  await page.route(/\/api\/visits(?:\?.*)?$/, async route => {
    const url = new URL(route.request().url());
    const original = await route.fetch();
    const body = await original.json();
    template = body.visits[0] ?? template;
    if (!template) throw new Error('expected a fixture visit');
    const offset = Number(url.searchParams.get('offset') || 0);
    const visits = offset === 0
      ? Array.from({ length: 300 }, (_, i) => ({ ...template, id: `page-one-${i}`, customerName: `عميل صفحة أولى ${i}` }))
      : [{ ...template, id: 'page-two', customerName: 'عميل الصفحة التالية' }];
    await route.fulfill({ json: { visits, total: 301, offset, limit: 300 } });
  });
  await page.locator('button.nav-item').filter({ hasText: 'الزيارات والطلبيات' }).click();
  const controls = page.locator('[aria-label="صفحات الزيارات"]');
  await expect(controls).toContainText('٣٠١');
  await expect(page.getByRole('button', { name: 'الصفحة السابقة' })).toBeDisabled();
  const search = page.getByLabel('بحث في الزيارات');
  await search.fill('عميل');
  await page.getByRole('button', { name: 'الصفحة التالية' }).click();
  await expect(page.getByRole('heading', { name: /عميل الصفحة التالية/ })).toBeVisible();
  await expect(search).toHaveValue('عميل');
  await expect(page.getByRole('button', { name: 'الصفحة التالية' })).toBeDisabled();
  await page.getByRole('button', { name: 'الصفحة السابقة' }).click();
  await expect(page.getByRole('heading', { name: /عميل صفحة أولى 0/ })).toBeVisible();
  await expect(search).toHaveValue('عميل');
});
