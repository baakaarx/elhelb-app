import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { submitLogin } from './helpers';
import { E2E_ADMIN } from './fixtures';

test('burst of live orders refreshes the dashboard in batches without losing the latest order', async ({ page }) => {
  // Other tests revoke the shared setup session; this test opens its own manager session.
  await page.goto('/');
  await submitLogin(page, E2E_ADMIN.email, E2E_ADMIN.password);
  await expect(page.getByRole('button', { name: 'خروج' })).toBeVisible();
  await expect(page.getByText('متصل بالبث الحي').first()).toBeVisible();
  const token = await page.evaluate(() => localStorage.getItem('mandoub.token'));
  const admin = { 'X-Mandoub-Token': token!, 'X-Mandoub-Client': 'admin' };
  const post = async (path: string, data: object, headers = admin) => {
    const response = await page.request.post(path, { data, headers });
    expect(response.ok(), await response.text()).toBeTruthy();
    return response.json();
  };
  const suffix = randomUUID();
  const email = `burst-${suffix}@example.test`, password = 'RepPassword123!';
  const rep = (await post('/api/reps', { name: 'مهندس تدفق الطلبات', email, password, region: 'القاهرة' })).user;
  const customer = (await post('/api/customers', { name: `عميل تدفق ${suffix}`, repId: rep.id })).customer;
  const product = (await post('/api/warehouse/products', { name: `صنف تدفق ${suffix}`, category: 'other', unit: 'عبوة' })).product;
  const login = await post('/api/auth/login', { email, password }, {});
  const repHeaders = { Authorization: `Bearer ${login.token}`, 'X-Mandoub-Client': 'rep' };
  await page.locator('button.nav-item').filter({ hasText: 'الزيارات والتقارير' }).click();
  await page.getByRole('tab', { name: /الطلبيات/ }).click();
  await expect(page.getByRole('searchbox', { name: 'بحث في الطلبيات' })).toBeVisible();
  await page.waitForTimeout(1500); // settle the initial socket connection and screen load
  let overviewRequests = 0;
  const errors: number[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/overview') overviewRequests++; });
  page.on('response', response => { if (new URL(response.url()).pathname.startsWith('/api/') && response.status() >= 400) errors.push(response.status()); });
  const ids = Array.from({ length: 20 }, () => randomUUID());
  await Promise.all(ids.map(id => post('/api/orders', { id, customerId: customer.id, lines: [{ productId: product.id, qty: 1 }], send: true }, repHeaders)));
  await expect(page.locator('.order-notice')).toContainText(customer.name);
  await expect.poll(() => overviewRequests, { timeout: 10000 }).toBeGreaterThan(0);
  await page.waitForTimeout(1500);
  expect(overviewRequests).toBeLessThanOrEqual(4);
  expect(errors).toEqual([]);
  await expect(page.getByText('حالة الطلبيات اتغيرت', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: 'تسجيل فاتورة', exact: true }).click();
  await page.getByRole('combobox', { name: 'نوع الفاتورة' }).selectOption('order');
  for (const id of ids) await expect(page.getByRole('combobox', { name: 'الطلبية' }).locator(`option[value="${id}"]`)).toHaveCount(1);
});
