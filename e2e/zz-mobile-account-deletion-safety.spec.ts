import { test, expect, type Page } from '@playwright/test';
import { E2E_API, E2E_REPS, E2E_REP_PASSWORD } from './fixtures';

async function settings(page: Page) {
  await page.setViewportSize({ width: 420, height: 850 });
  await page.goto(`${E2E_API}/app/`);
  await page.getByPlaceholder('rep@company.com').fill(E2E_REPS[0].email);
  await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);
  await page.getByRole('button', { name: 'دخول', exact: true }).click();
  await expect(page.getByRole('button', { name: 'تسجيل طلبية' })).toBeVisible();
  await page.getByRole('tab', { name: 'حسابي' }).click();
  await page.getByLabel('تأكيد البريد الإلكتروني').fill(E2E_REPS[0].email);
}

test('corrupt queue prevents deletion by default and explicit override requires confirmation', async ({ page }) => {
  await settings(page);
  await page.evaluate(() => localStorage.setItem('mandoub.outbox', '{broken'));
  let requests = 0;
  await page.route('**/api/me', async route => {
    if (route.request().method() === 'DELETE') { requests++; await route.fulfill({ status: 503, json: {error: 'temporary'} }); }
    else await route.continue();
  });
  page.once('dialog', d => d.accept());
  await page.getByRole('button', { name: 'حذف حسابي نهائيًا' }).click();
  await expect(page.getByRole('alert')).toContainText('لم نطلب حذف الحساب');
  expect(requests).toBe(0);
  expect(await page.evaluate(() => localStorage.getItem('mandoub.outbox'))).toBe('{broken');
  page.once('dialog', d => d.dismiss());
  await page.getByRole('button', { name: 'حذف رغم تعذر المزامنة' }).click();
  expect(requests).toBe(0);
  page.once('dialog', d => d.accept());
  await page.getByRole('button', { name: 'حذف رغم تعذر المزامنة' }).click();
  await expect(page.getByRole('alert')).toContainText('قد يكون الحساب اتحذف');
  expect(requests).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem('mandoub.outbox'))).toBe('{broken');
});

test('an item arriving after the empty check survives deletion', async ({ page }) => {
  await settings(page);
  let arrived = '';
  await page.route('**/api/me', async route => {
    if (route.request().method() !== 'DELETE') return route.continue();
    arrived = JSON.stringify([{key:'late', kind:'order', payload:'{"id":"late"}', createdAt:Date.now(), attempts:0, rejected:false}]);
    await page.evaluate(value => localStorage.setItem('mandoub.outbox', value), arrived);
    await route.fulfill({status: 200, json: {ok:true}});
  });
  const dialogs: string[] = [];
  await expect(page.getByText(/سجل التدقيق يبقى بلا حذف تلقائي/)).toBeVisible();
  page.on('dialog', async d => { dialogs.push(d.message()); await d.accept(); });
  await page.getByRole('button', { name: 'حذف حسابي نهائيًا' }).click();
  await expect(page.getByPlaceholder('rep@company.com')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('mandoub.outbox'))).toBe(arrived);
  expect(dialogs.some(message => message.includes('لم نمسحها'))).toBe(true);
  expect(dialogs.some(message => message.includes('سجل التدقيق يفضل بلا حذف تلقائي'))).toBe(true);
});
