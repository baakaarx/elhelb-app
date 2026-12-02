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
  // The delivery is stock: the shelf grew by what was received on top of the opening two.
  const after = (await (await page.request.get(`/api/warehouse/stock?warehouseId=${warehouse}`, { headers })).json()).stock.find((x: { id: string }) => x.id === product).qty;
  expect(after).toBe(26);
  expect(after).toBe(2 + 24);

  // It shows in the warehouse's own lot table, with what is left. The panel also holds the alert
  // list and a warehouse picker full of names, so the assertion is pinned to the table row.
  // The table is rendered with the warehouse's lots; waiting for it first keeps the row assertion
  // from passing for the wrong reason. The row shows what this batch still holds — 24 — not the
  // 26 on the shelf, because the opening 2 were never given a batch number.
  await expect(panel.locator('table.kpi-table')).toBeVisible();
  const row = panel.locator('table.kpi-table tbody tr').filter({ hasText: 'B-2026-14' });
  await expect(row).toContainText('٢٤');

  // And the alert list answers «what expires next» in words, not as a raw date. It is scoped to the
  // chosen warehouse, so this run's batch is in it rather than buried under other shelves' lots.
  const alerts = page.getByRole('region', { name: 'صلاحيات قريبة أو منتهية' });
  const alert = alerts.locator('li').filter({ hasText: 'B-2026-14' });
  await expect(alert).toContainText('باقي ٧ يوم');
});

test('صلاحية منتهية بتظهر منفصلة، والبيع بيرفض المنتهي قبل ما يخصم', async ({ page }) => {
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
  // The picker defaults to the first non-damaged warehouse, so select this run's shelf first.
  const picker = page.getByRole('region', { name: 'التشغيلات والصلاحية' }).locator('label.field').filter({ has: page.getByText('المخزن', { exact: true }) }).locator('select');
  await picker.selectOption(warehouse);
  const alerts = page.getByRole('region', { name: 'صلاحيات قريبة أو منتهية' });
  const expiredRow = alerts.locator('li').filter({ hasText: 'OLD-BATCH' });
  await expect(expiredRow).toContainText('منتهية من ٥ يوم');

  // A sale would have taken the expired units first, so it is refused rather than served: the date
  // on the carton is what makes the whole feature worth having.
  const customer = (await send('/api/customers', { name: `عميل انتهاء ${stamp}` })).customer.id;
  const refused = await page.request.post('/api/sales', {
    headers, data: { id: randomUUID(), customerId: customer, warehouseId: warehouse, paid: 0, lines: [{ productId: product, qty: 4, price: 100 }] },
  });
  expect(refused.status()).toBe(409);
  expect((await refused.json()).code).toBe('LOT_EXPIRED');

  // The way out is a person, not the till: a stocktake writes the three expired units off (13 on the
  // shelf, the opening one plus 3 + 10), and only then does the fresh batch become sellable.
  await send('/api/stock/counts', { id: randomUUID(), warehouseId: warehouse, productId: product, countedQty: 10, reason: 'سحب تشغيلة منتهية الصلاحية' });
  const sold = await send('/api/sales', { id: randomUUID(), customerId: customer, warehouseId: warehouse, paid: 0, lines: [{ productId: product, qty: 4, price: 100 }] });
  expect(sold.ok).toBe(true);
  // The shelf held 14: one opening unit with no batch, 3 expired, 10 fresh. Counting 10 removes four
  // — the three expired units first, then one fresh — leaving 0 and 9. The sale of four comes off the
  // only batch with goods left, leaving five.
  const remaining = (await (await page.request.get(`/api/stock/lots?warehouseId=${warehouse}&productId=${product}`, { headers })).json()).lots as Array<{ batch: string; qty: number }>;
  expect(remaining.find(l => l.batch === 'OLD-BATCH').qty).toBe(0);
  expect(remaining.find(l => l.batch === 'NEW-BATCH').qty).toBe(5);
});
