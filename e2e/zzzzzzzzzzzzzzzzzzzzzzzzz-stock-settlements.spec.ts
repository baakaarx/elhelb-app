import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { submitLogin } from './helpers';
import { E2E_ADMIN } from './fixtures';

/**
 * «الجرد والتسويات» from the office screen.
 *
 * The number the owner reads afterwards is the point: a stocktake must leave the book equal to what
 * the counter found, not to what the book already said.
 *
 * Customer returns are not here — they are filed against an invoice, on the sales screen.
 *
 * Signs in for real: this file runs late in the suite, after the shared setup token can expire.
 */
async function office(page: import('@playwright/test').Page) {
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
  return { headers, send };
}

test('الجرد بيساوي الدفتري بالفعلي، والفرق بس هو اللي بيتحرك', async ({ page }) => {
  const { headers, send } = await office(page);
  const stamp = Date.now();
  const warehouse = (await send('/api/warehouse/warehouses', { name: `مخزن جرد ${stamp}` })).warehouse.id;
  const product = (await send('/api/warehouse/products', { name: `صنف جرد ${stamp}`, category: 'other', unit: 'كيس' })).product.id;
  await send('/api/warehouse/movements', { id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 10 });
  const stockOf = async () =>
    (await (await page.request.get(`/api/warehouse/stock?warehouseId=${warehouse}`, { headers })).json()).stock.find((x: { id: string }) => x.id === product).qty;
  expect(await stockOf()).toBe(10);

  // Its own tab: on the warehouses page these fields would have collided with the movement form's
  // 「الصنف」 and 「الكمية」, which the rest of the suite addresses by that name.
  await page.getByRole('button', { name: 'الجرد والتسويات', exact: true }).click();
  const panel = page.getByRole('region', { name: 'الجرد والتسويات' });
  await expect(panel).toBeVisible();
  // The panel's own warehouse picker, not the one inside a form: its label text is exactly «المخزن».
  const picker = panel.locator('label.field').filter({ has: page.getByText('المخزن', { exact: true }) }).locator('select');
  await picker.selectOption(warehouse);
  // The forms appear only once that warehouse's balances are loaded.
  const countForm = panel.getByRole('form', { name: 'جرد صنف' });
  await expect(countForm).toBeVisible();
  await expect(countForm.getByRole('combobox', { name: 'الصنف' })).toContainText('الدفتري ١٠');
  await countForm.getByRole('combobox', { name: 'الصنف' }).selectOption(product);
  await countForm.getByRole('textbox', { name: 'الكمية الفعلية المعدودة' }).fill('8.5');
  await countForm.getByRole('textbox', { name: 'سبب الجرد' }).fill('تلف أثناء التخزين');
  // The form tells the operator the difference before it is saved.
  await expect(countForm).toContainText('ناقص ١٫٥');
  await countForm.getByRole('button', { name: 'تسجيل الجرد' }).click();
  // Addressed through the form that owns it. The panel holds two forms and each now reports its
  // own result, so `panel.getByRole(...)` would match whichever happened to be there — strict mode
  // would pass on one and silently assert the other the day both are present.
  await expect(countForm.getByRole('status')).toContainText('الفِعلي ٨٫٥');
  expect(await stockOf()).toBe(8.5);

  // The settlement log shows both numbers and the reason, not just the new balance.
  const log = panel.locator('h4', { hasText: 'سجل التسويات' }).locator('xpath=following-sibling::ul[1]');
  await expect(log).toContainText('الدفتري ١٠');
  await expect(log).toContainText('الفعلي ٨٫٥');
  await expect(log).toContainText('تلف أثناء التخزين');

  // And the warehouse history itself calls it a stocktake rather than an anonymous movement.
  const movements = (await (await page.request.get(`/api/warehouse/movements?warehouseId=${warehouse}`, { headers })).json()).movements;
  expect(movements.filter((m: { kind: string }) => m.kind === 'count')).toHaveLength(1);
});

