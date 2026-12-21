import { test, expect } from '@playwright/test';
import { submitLogin } from './helpers';
import { E2E_ADMIN, E2E_API } from './fixtures';

/**
 * «حسابات المكتب» shows every account and offers to create, reset and suspend them — but the
 * server allows none of that unless the caller is the owner, the oldest active full-scope
 * account. The screen read `canManage` off the response to know this and then never used it:
 * a sales clerk who was not the owner saw a full management form and two buttons per row, and
 * each one answered 403.
 *
 * A clerk is created here with `full` scope, because a warehouse account never reaches this
 * screen at all — `App` sends that scope to the warehouse shell before any tab renders.
 *
 * This test signs in through the form rather than borrowing `E2E_ADMIN_TOKEN`. That token is
 * process-wide and `session.spec.ts` logs it out for real against the API; every later file
 * that reuses it is signed out. Sorting decides who is affected, so the failure moves whenever
 * a spec is added — which is what makes a shared live session a bad fixture, not a bad test.
 */
test('a full-scope clerk who is not the owner sees no account controls that the server would refuse', async ({ page }) => {
  // An owner session of this test's own, ended before the test does anything else.
  const owner = await page.request.post(`${E2E_API}/api/auth/login`, { data: E2E_ADMIN });
  expect(owner.ok(), await owner.text()).toBeTruthy();
  const ownerToken = (await owner.json()).token as string;

  const email = `clerk-owner-only-${Date.now()}@test.example`;
  const password = 'ClerkPassword123!';
  const created = await page.request.post(`${E2E_API}/api/staff`, {
    headers: { 'X-Mandoub-Token': ownerToken, 'X-Mandoub-Client': 'admin' },
    data: { name: 'موظف مبيعات', email, password, accessScope: 'full' },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  await page.request.post(`${E2E_API}/api/auth/logout`, {
    headers: { 'X-Mandoub-Token': ownerToken, 'X-Mandoub-Client': 'admin' },
  });

  await page.goto('/');
  await submitLogin(page, email, password);
  await expect(page.getByRole('heading', { level: 1, name: 'مركز العمليات (GPS)' })).toBeVisible();

  await page.getByRole('button', { name: 'حسابات المكتب', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'حسابات المكتب والمخازن' })).toBeVisible();

  // The account list still loads — it carries this clerk's own row — and says so.
  await expect(page.locator('.staff-row').first()).toBeVisible();
  await expect(page.getByText('إدارة الحسابات لصاحب الحساب الأساسي فقط؛ بتشوف حسابك انت بس.')).toBeVisible();

  // Nothing here may look actionable if the server will refuse it.
  await expect(page.getByRole('heading', { name: 'حساب جديد' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'كلمة مرور جديدة' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /إيقاف الحساب|تفعيل الحساب/ })).toHaveCount(0);

  // And the refusal is real, not something the screen invented: the same call this screen would
  // have made comes back 403 for this session.
  const refused = await page.evaluate(async () => {
    const token = localStorage.getItem('mandoub.token');
    const response = await fetch('/api/staff', {
      method: 'POST',
      headers: { 'X-Mandoub-Token': token || '', 'X-Mandoub-Client': 'admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'محاولة', email: 'attempt@test.example', password: 'WhateverPassword123!', accessScope: 'warehouse' }),
    });
    return response.status;
  });
  expect(refused).toBe(403);
});

test('the owner still gets the controls', async ({ page }) => {
  await page.goto('/');
  await submitLogin(page, E2E_ADMIN.email, E2E_ADMIN.password);
  await expect(page.getByRole('heading', { level: 1, name: 'مركز العمليات (GPS)' })).toBeVisible();

  await page.getByRole('button', { name: 'حسابات المكتب', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'حساب جديد' })).toBeVisible();
  await expect(page.locator('.staff-row').first().getByRole('button', { name: 'كلمة مرور جديدة' })).toBeVisible();
  await expect(page.getByText('إدارة الحسابات لصاحب الحساب الأساسي فقط؛ بتشوف حسابك انت بس.')).toHaveCount(0);
});
