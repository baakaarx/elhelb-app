import { test, expect, type Page } from '@playwright/test';
import { E2E_API, E2E_REPS, E2E_REP_PASSWORD } from './fixtures';

test('بحث اختيار العميل متطابق في الطلبية والزيارة مع إبقاء حد العرض', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 850 });
  const customers = Array.from({ length: 13 }, (_, i) => ({
    id: `picker-${i}`, name: `عميل اختبار ${i}`, phone: `010000000${String(i).padStart(2, '0')}`,
    governorate: '', district: '', village: '', notes: '', stage: 'new', active: true,
    visitCount: 0, lastVisitAt: null, openVisits: 0, repName: '',
  }));
  customers.push({ ...customers[0], id: 'target', name: 'أحمد يحيى', phone: '01012345678', governorate: 'الإسكندرية', district: 'إيتاي', village: 'القَرْيَة' });
  // UI-only fixtures: no customer, visit, or shift is written to the isolated server.
  await page.route('**/api/customers?*', route => route.fulfill({ json: { customers, hasMore: false } }));
  await page.route('**/api/me/shift?*', route => route.fulfill({ json: { shift: { id: 'fixture', user_id: 'fixture', started_at: Date.now(), ended_at: null }, consentVersion: '1.0' } }));
  await page.route('**/api/me/summary', async route => {
    const upstream = await route.fetch();
    const body = await upstream.json(); body.openVisit = null;
    await route.fulfill({ response: upstream, json: body });
  });
  await page.goto(`${E2E_API}/app/`);
  await page.getByPlaceholder('rep@company.com').fill(E2E_REPS[0].email);
  await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);
  await page.getByRole('button', { name: 'دخول', exact: true }).click();
  await expect(page.getByRole('button', { name: 'تسجيل طلبية' })).toBeVisible();

  async function checkPicker(p: Page) {
    const search = p.getByPlaceholder('مثال: محمود أو 010');
    await expect(search).toBeVisible();
    await expect(p.getByText(/عميل تاني — كمّل كتابة في البحث/)).toBeVisible();
    await expect(p.getByRole('button', { name: /أحمد يحيى/ })).toHaveCount(0);
    for (const term of ['احمد يحيي', '٠١٠١٢٣٤٥٦٧٨', 'ايتاي', 'القرية', 'الاسكندرية']) {
      await search.fill(term);
      await expect(p.getByRole('button', { name: /أحمد يحيى/ })).toBeVisible();
      await expect(p.getByRole('button', { name: /عميل اختبار/ })).toHaveCount(0);
    }
    await search.fill('غير موجود');
    await expect(p.getByText(/مفيش عميل في قائمتك بالاسم ده/)).toBeVisible();
    await search.fill('احمد');
    await p.getByRole('button', { name: /أحمد يحيى/ }).click();
    await expect(p.getByRole('button', { name: 'اختار واحد تاني' })).toBeVisible();
    await p.getByRole('button', { name: 'اختار واحد تاني' }).click();
    await expect(search).toHaveValue('');
    await p.getByRole('button', { name: 'إغلاق' }).click();
  }
  await page.getByRole('button', { name: 'تسجيل طلبية' }).click();
  await checkPicker(page);
  await page.getByRole('tab', { name: 'الزيارات' }).click();
  await page.getByRole('button', { name: '+ تسجيل زيارة جديدة' }).click();
  await checkPicker(page);
});
