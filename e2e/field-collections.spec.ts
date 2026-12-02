import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { signInAsManager } from './helpers';
import { E2E_REP_PASSWORD, E2E_REPS } from './fixtures';

/**
 * The office side of a field collection, end to end.
 *
 * The whole point of the feature is a negative: a request that is still pending must leave every
 * money number exactly where it was. So the test first proves the balance does not move, and only
 * then proves that approving it moves the balance once — twice would mean the customer paid twice.
 */
test('طلب تحصيل معلّق ما بيغيّرش الرصيد، والموافقة بتسجّل دفعة واحدة', async ({ page }) => {
  await signInAsManager(page);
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

  // An invoice of 500 with 0 paid: the balance is unambiguous, so any movement shows up. The
  // invoice itself is not read back — /api/sales answers with the request id, and the balance below
  // is what this test is actually about.
  const warehouse = (await send('/api/warehouse/warehouses', { name: `مخزن تحصيل ${Date.now()}` })).warehouse;
  const product = (await send('/api/warehouse/products', { name: `صنف تحصيل ${Date.now()}`, category: 'other', unit: 'عبوة' })).product;
  await send('/api/warehouse/movements', { id: randomUUID(), kind: 'opening', productId: product.id, toWarehouseId: warehouse.id, qty: 10 });
  await send('/api/sales', {
    id: randomUUID(), customerId: customer.id, warehouseId: warehouse.id, repId: rep.id,
    lines: [{ productId: product.id, qty: 1, price: 500 }], paid: 0,
  });
  // The balance lives on the statement, not on the customer list.
  const balanceOf = async () => (await (await page.request.get(`/api/sales/statement/${customer.id}`, { headers })).json()).balance;
  const before = await balanceOf();
  expect(before).toBeGreaterThan(0);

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
  const row = page.locator('li.panel').filter({ hasText: customer.name });
  await expect(row).toContainText('مستني المكتب');
  await expect(row).toContainText('٣٠٠');

  // Approving is what writes the payment — once.
  await row.locator('select').selectOption('cash');
  await row.getByRole('button', { name: 'تأكيد واستلام' }).click();
  await expect(pageRoot.getByRole('status')).toContainText('اتسجل في حسابه');
  expect(await balanceOf()).toBe(before - 300);

  // The approved tab shows the link back to the payment it created, and the money doesn't move twice.
  await page.getByRole('button', { name: 'اتأكد', exact: true }).click();
  const approved = pageRoot.locator('li.panel').filter({ hasText: customer.name });
  await expect(approved).toContainText('اتسجلت دفعة في حساب العميل');
  expect(await balanceOf()).toBe(before - 300);
});

test('رفض الطلب ما بيغيّرش الرصيد وبيوضّح السبب للمهندس', async ({ page }) => {
  await signInAsManager(page);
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
  const row = pageRoot.locator('li.panel').filter({ hasText: customer.name });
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
