import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { submitLogin } from './helpers';
import { E2E_ADMIN } from './fixtures';

/**
 * «رقم التشغيلة والصلاحية» from the office screen.
 *
 * The reader of the alert list is the person deciding what to sell first, so the test checks the
 * sentence they actually see — «منتهية من ٥ يوم» and «باقي ٧ يوم» — not a number in the database.
 */
const day = (offset: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date(Date.now() + offset * 86_400_000));

test('استلام تشغيلة بيظهر في الجدول، والصلاحية القريبة بتظهر في التنبيه', async ({ page }) => {
  await page.goto('/');
  await submitLogin(page, E2E_ADMIN.email, E2E_ADMIN.password);
  await expect(page.getByRole('button', { name: 'خروج' })).toBeVisible();
  const token = await page.evaluate(() => localStorage.getItem('mandoub.token'));
  const headers = { 'X-Mandoub-Token': token!, 'X-Mandoub-Client': 'admin' };
  const send = async (path: string, data: object) => {
    const r = await page.request.post(path, { headers, data });
    expect(r.ok(), `${path} ${await r.text()}`).toBeTruthy();
    return r.json();
  };
  const stamp = Date.now();
  const warehouse = (await send('/api/warehouse/warehouses', { name: `مخزن تشغيلات ${stamp}` })).warehouse.id;
  const product = (await send('/api/warehouse/products', { name: `مبيد تشغيلة ${stamp}`, category: 'pesticide', unit: 'عبوة' })).product.id;
  await send('/api/warehouse/movements', { id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 2 });

  await page.getByRole('button', { name: 'الجرد والتسويات', exact: true }).click();
  const panel = page.getByRole('region', { name: 'التشغيلات والصلاحية' });
  await expect(panel).toBeVisible();
  const picker = panel.locator('label.field').filter({ has: page.getByText('المخزن', { exact: true }) }).locator('select');
  await picker.selectOption(warehouse);
  const form = panel.getByRole('form', { name: 'استلام تشغيلة' });
  await expect(form).toBeVisible();
  await form.getByRole('combobox', { name: 'الصنف' }).selectOption(product);
  await form.getByRole('textbox', { name: 'رقم التشغيلة' }).fill('B-2026-14');
  await form.getByLabel('تاريخ الصلاحية').fill(day(7));
  await form.getByRole('textbox', { name: 'الكمية المستلمة' }).fill('24');
  await form.getByRole('button', { name: 'تسجيل الاستلام' }).click();

  await expect(panel.getByRole('status')).toContainText('اتسجلت تشغيلة B-2026-14');
  // The delivery is stock: the shelf grew by what was received.
  const after = (await (await page.request.get(`/api/warehouse/stock?warehouseId=${warehouse}`, { headers })).json()).stock.find((x: { id: string }) => x.id === product).qty;
  expect(after).toBe(26);

  // It shows in the warehouse's own lot table, with what is left. The panel also holds the alert
  // list and a warehouse picker full of names, so the assertion is pinned to the table row.
  // Wait for the table to exist first: the row is rendered only after the warehouse's lots load,
  // and a count assertion on a not-yet-mounted locator passes for the wrong reason.
  // The panel says «مفيش تشغيلات» / «جارٍ تحميل» when the list is empty or still loading, so a
  // failure here is a real screen fault rather than a timing artefact.
  try { await expect(panel.locator('table.kpi-table')).toBeVisible({ timeout: 15_000 }); }
  catch { console.log('PANEL-STATE:', (await panel.innerText()).replace(/\s+/g, ' ').slice(0, 900)); throw new Error('lot table missing'); }
  const row = panel.locator('table.kpi-table tbody tr').filter({ hasText: 'B-2026-14' });
  await expect(row).toContainText('٢٦');

  // And the alert list answers «what expires next» in words, not as a raw date.
  const alerts = page.getByRole('region', { name: 'صلاحيات قريبة أو منتهية' });
  await expect(alerts).toContainText('باقي ٧ يوم');
  await expect(alerts).toContainText('B-2026-14');
});

test('صلاحية منتهية بتظهر منفصلة، والبيع بيخصم الأقرب انتهاءً أولًا', async ({ page }) => {
  await page.goto('/');
  await submitLogin(page, E2E_ADMIN.email, E2E_ADMIN.password);
  await expect(page.getByRole('button', { name: 'خروج' })).toBeVisible();
  const token = await page.evaluate(() => localStorage.getItem('mandoub.token'));
  const headers = { 'X-Mandoub-Token': token!, 'X-Mandoub-Client': 'admin' };
  const send = async (path: string, data: object) => {
    const r = await page.request.post(path, { headers, data });
    expect(r.ok(), `${path} ${await r.text()}`).toBeTruthy();
    return r.json();
  };
  const stamp = Date.now();
  const warehouse = (await send('/api/warehouse/warehouses', { name: `مخزن انتهاء ${stamp}` })).warehouse.id;
  const product = (await send('/api/warehouse/products', { name: `مبيد انتهاء ${stamp}`, category: 'pesticide', unit: 'عبوة' })).product.id;
  await send('/api/warehouse/movements', { id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 1 });
  const lot = (batch: string, offset: number, qty: number) =>
    send('/api/stock/lots', { id: randomUUID(), warehouseId: warehouse, productId: product, batch, expiresOn: day(offset), qty });
  await lot('OLD-BATCH', -5, 3);
  await lot('NEW-BATCH', 120, 10);

  await page.getByRole('button', { name: 'الجرد والتسويات', exact: true }).click();
  const alerts = page.getByRole('region', { name: 'صلاحيات قريبة أو منتهية' });
  await expect(alerts).toContainText('منتهية من ٥ يوم');
  await expect(alerts).toContainText('OLD-BATCH');

  // A sale of four must empty the expired batch first, then take one from the fresh one.
  const customer = (await send('/api/customers', { name: `عميل انتهاء ${stamp}` })).customer.id;
  await send('/api/sales', { id: randomUUID(), customerId: customer, warehouseId: warehouse, paid: 0, lines: [{ productId: product, qty: 4, price: 100 }] });
  const remaining = (await (await page.request.get(`/api/stock/lots?warehouseId=${warehouse}&productId=${product}`, { headers })).json()).lots as Array<{ batch: string; qty: number }>;
  expect(remaining.find(l => l.batch === 'OLD-BATCH').qty).toBe(0);
  expect(remaining.find(l => l.batch === 'NEW-BATCH').qty).toBe(9);
});
