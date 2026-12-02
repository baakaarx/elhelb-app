import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { submitLogin } from './helpers';
import { E2E_ADMIN, E2E_REP_PASSWORD, E2E_REPS } from './fixtures';

/**
 * The office side of a field collection, end to end.
 *
 * The whole point of the feature is a negative: a request that is still pending must leave every
 * money number exactly where it was. So the test first proves the balance does not move, and only
 * then proves that approving it moves the balance once — twice would mean the customer paid twice.
 *
 * Everything here is measured on a customer created by this file, and the file name sorts last on
 * purpose: the suite shares one database, and an approved collection is a real receipt that moves
 * the company totals — correct behaviour, but it would break specs that assert absolute totals.
 * A balance is per customer, so it is the one number this file can assert safely.
 */
test('طلب تحصيل معلّق ما بيغيّرش الرصيد، والموافقة بتسجّل دفعة واحدة', async ({ page }) => {
  // A real sign-in, not the shared setup token: this file runs last, and a session minted at the
  // start of the suite can already be expired by the time the late files run.
  await page.goto('/');
  await submitLogin(page, E2E_ADMIN.email, E2E_ADMIN.password);
  await expect(page.getByRole('button', { name: 'خروج' })).toBeVisible();
  const token = await page.evaluate(() => localStorage.getItem('mandoub.token'));
  const headers = { 'X-Mandoub-Token': token!, 'X-Mandoub-Client': 'admin' };
  const send = async (path: string, data: object, h: object = headers) => {
    const r = await page.request.post(path, { headers: h as Record<string, string>, data });
    expect(r.ok(), `${path} ${await r.text()}`).toBeTruthy();
    return await r.json();
  };

  const repList = await (await page.request.get('/api/reps', { headers })).json();
  const rep = repList.reps.find((x: { email: string }) => x.email === E2E_REPS[0].email);
  const customer = (await send('/api/customers', { name: `عميل تحصيل ${Date.now()}`, repId: rep.id })).customer;

  // No invoice: a customer who owes nothing is the cleanest baseline. A confirmed collection then
  // leaves a negative balance — credit, exactly like a receipt from the sales screen — and one
  // approval must show up there once, not twice.
  // The balance lives on the statement, not on the customer list.
  const balanceOf = async () => (await (await page.request.get(`/api/sales/statement/${customer.id}`, { headers })).json()).balance;
  const before = await balanceOf();
  expect(before).toBe(0);

  // The engineer files the claim through the phone's API, with the phone's own session.
  const login = await page.request.post('/api/auth/login', { data: { email: E2E_REPS[0].email, password: E2E_REP_PASSWORD, deviceId: 'e2e-field-collection' } });
  expect(login.ok(), await login.text()).toBeTruthy();
  const phoneToken = (await login.json()).token;
  const requestId = randomUUID();
  const filed = await page.request.post('/api/field-collections', {
    headers: { 'X-Mandoub-Token': phoneToken, 'X-Mandoub-Client': 'mobile' },
    data: { id: requestId, customerId: customer.id, amount: 300, note: 'قبضت في البيت' },
  });
  expect(filed.ok(), await filed.text()).toBeTruthy();

  // A pending request is paperwork, not money: not one number may move.
  expect(await balanceOf()).toBe(before);

  await page.getByRole('button', { name: 'تحصيل الميدان', exact: true }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'تحصيل الميدان' })).toBeVisible();
  // The shell has its own status regions, so every assertion below is scoped to this page.
  const pageRoot = page.locator('section.page').filter({ has: page.getByRole('heading', { level: 2, name: 'تحصيل الميدان' }) });
  const row = pageRoot.locator('ul.stack-list > li').filter({ hasText: customer.name });
  await expect(row).toContainText('مستني المكتب');
  await expect(row).toContainText('٣٠٠');

  // Approving is what writes the payment — once.
  await row.locator('select').selectOption('cash');
  await row.getByRole('button', { name: 'تأكيد واستلام' }).click();
  await expect(pageRoot.getByRole('status')).toContainText('اتسجل في حسابه');
  expect(await balanceOf()).toBe(before - 300);

  // The approved tab shows the link back to the payment it created, and the money doesn't move twice.
  await page.getByRole('button', { name: 'اتأكد', exact: true }).click();
  const approved = pageRoot.locator('ul.stack-list > li').filter({ hasText: customer.name });
  await expect(approved).toContainText('اتسجلت دفعة في حساب العميل');
  expect(await balanceOf()).toBe(before - 300);
});

test('رفض الطلب ما بيغيّرش الرصيد وبيوضّح السبب للمهندس', async ({ page }) => {
  // A real sign-in, not the shared setup token: this file runs last, and a session minted at the
  // start of the suite can already be expired by the time the late files run.
  await page.goto('/');
  await submitLogin(page, E2E_ADMIN.email, E2E_ADMIN.password);
  await expect(page.getByRole('button', { name: 'خروج' })).toBeVisible();
  const token = await page.evaluate(() => localStorage.getItem('mandoub.token'));
  const headers = { 'X-Mandoub-Token': token!, 'X-Mandoub-Client': 'admin' };
  const send = async (path: string, data: object, h: object = headers) => {
    const r = await page.request.post(path, { headers: h as Record<string, string>, data });
    expect(r.ok(), `${path} ${await r.text()}`).toBeTruthy();
    return await r.json();
  };
  const repList = await (await page.request.get('/api/reps', { headers })).json();
  const rep = repList.reps.find((x: { email: string }) => x.email === E2E_REPS[0].email);
  const customer = (await send('/api/customers', { name: `عميل رفض ${Date.now()}`, repId: rep.id })).customer;
  // The balance lives on the statement, not on the customer list.
  const balanceOf = async () => (await (await page.request.get(`/api/sales/statement/${customer.id}`, { headers })).json()).balance;
  const login = await page.request.post('/api/auth/login', { data: { email: E2E_REPS[0].email, password: E2E_REP_PASSWORD, deviceId: 'e2e-field-reject' } });
  const phoneToken = (await login.json()).token;
  const filed = await page.request.post('/api/field-collections', {
    headers: { 'X-Mandoub-Token': phoneToken, 'X-Mandoub-Client': 'mobile' },
    data: { id: randomUUID(), customerId: customer.id, amount: 120 },
  });
  expect(filed.ok(), await filed.text()).toBeTruthy();
  const before = await balanceOf();

  await page.getByRole('button', { name: 'تحصيل الميدان', exact: true }).click();
  const pageRoot = page.locator('section.page').filter({ has: page.getByRole('heading', { level: 2, name: 'تحصيل الميدان' }) });
  const row = pageRoot.locator('ul.stack-list > li').filter({ hasText: customer.name });
  // A rejection without a reason is a dead end for the engineer, so the button stays disabled.
  const reject = row.getByRole('button', { name: 'رفض' });
  await expect(reject).toBeDisabled();
  await row.getByRole('textbox').fill('الإيصال مش واضح');
  await reject.click();
  await expect(pageRoot.getByRole('status')).toContainText('ما اتحسبتش');
  expect(await balanceOf()).toBe(before);

  // The engineer reads the decision, and sees why, on his own list.
  const mine = await (await page.request.get('/api/field-collections/mine', { headers: { 'X-Mandoub-Token': phoneToken, 'X-Mandoub-Client': 'mobile' } })).json();
  const decided = mine.collections.find((x: { customerId: string }) => x.customerId === customer.id);
  expect(decided.status).toBe('rejected');
  expect(decided.reason).toContain('الإيصال مش واضح');
});
