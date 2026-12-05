import { test, expect, type Page } from '@playwright/test';
import { request } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { E2E_ADMIN, E2E_API } from './fixtures';
import { signInAsManager } from './helpers';

/**
 * «المشتريات والربح», driven the way the office drives it.
 *
 * What a unit test cannot see, and this can:
 *   - that the screen is reachable at all and its numbers arrive from the server;
 *   - that an expense typed here moves the *net* line and leaves the *gross* line alone — the two
 *     numbers being different is the entire point of the screen, and a render that showed one twice
 *     would pass every server test;
 *   - that a purchase typed into the form raises the shelf and the average cost the screen shows.
 *
 * The seed is made through the API rather than the form, because the form is not what is under test
 * in the first two. Nothing here hardcodes an Arabic numeral: the digits are normalised the way the
 * rest of the suite does it, so an ICU build with a different numeral set fails for the right reason.
 */
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
/**
 * Arabic-Indic digits, the Arabic thousands separator and the Arabic decimal separator, back to plain
 * ASCII.
 *
 * «١٬١٥٠» and «٢٠٢٫٣٨» are both correct renderings for an Egyptian reader. A helper that strips the
 * thousands separator but leaves «٫» in place turns 202.38 into «202٫38», which then fails a
 * `toContain('202.38')` on a screen that is right — the exact mistake this suite must not make twice.
 */
const digits = (text: string) => text
  .replace(/[٬,\s\u066c\u02bc]/g, '')
  .replace(/\u066b/g, '.')
  .replace(/[٠-٩]/g, digit => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)));

async function seed() {
  const api = await request.newContext({ baseURL: E2E_API });
  try {
    const login = await api.post('/api/auth/login', { data: E2E_ADMIN });
    if (!login.ok()) throw new Error(`e2e: manager login failed (${login.status()})`);
    const { token } = await login.json();
    const auth = { Authorization: `Bearer ${token}` };
    const stamp = Date.now().toString().slice(-6);
    const warehouseName = `مخزن ربح ${stamp}`;
    const supplier = `مورد الربح ${stamp}`;
    const warehouse = (await (await api.post('/api/warehouse/warehouses', { data: { name: warehouseName }, headers: auth })).json()).warehouse.id as string;
    const productName = `سماد ربح ${stamp}`;
    const product = (await (await api.post('/api/warehouse/products', { data: { name: productName, category: 'fertilizer', unit: 'شيكارة' }, headers: auth })).json()).product.id as string;
    await api.post('/api/warehouse/movements', { data: { id: randomUUID(), kind: 'opening', productId: product, toWarehouseId: warehouse, qty: 100 }, headers: auth });
    // Buy 100 at 200: the running average the screen must show is 200, and 20,000 is owed.
    const bought = await api.post('/api/stock/purchases', {
      data: { id: randomUUID(), warehouseId: warehouse, productId: product, supplier, unitCost: 200, qty: 100, paid: 0 },
      headers: auth,
    });
    if (!bought.ok()) throw new Error(`e2e: purchase failed (${bought.status()}) ${await bought.text()}`);
    return { warehouse, warehouseName, product, productName, supplier };
  } finally {
    await api.dispose();
  }
}

async function openPurchases(page: Page) {
  await signInAsManager(page);
  await page.locator('button.nav-item').filter({ hasText: 'المشتريات والربح' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'المشتريات والربح' })).toBeVisible();
}

/** The pounds figure beside `label` in the profit grid — the one place those numbers are shown. */
async function amount(page: Page, label: string) {
  const cell = page.locator('.profit-summary > div').filter({ has: page.locator('span', { hasText: label }) }).first();
  return Number(digits(await cell.innerText()).replace(/[^\d.-]/g, ''));
}

test.describe('المشتريات والربح', () => {
  test('the screen opens, lists the purchase, and shows what the supplier is owed', async ({ page }) => {
    const { supplier } = await seed();
    await openPurchases(page);
    await expect(page.getByRole('heading', { level: 3, name: 'تسجيل مشترى' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 3, name: 'مستحقات الموردين' })).toBeVisible();

    const row = page.locator('.kpi-table tbody tr').filter({ hasText: supplier }).first();
    await expect(row).toContainText(supplier);
    // 100 sacks at 200 = 20,000 pounds, nothing paid, so the whole amount is owed.
    await expect.poll(async () => digits(await row.innerText())).toContain('20000');
  });

  test('an expense moves the net line and leaves the gross line alone', async ({ page }) => {
    await seed();
    await openPurchases(page);
    await expect(page.locator('.profit-summary > div').filter({ has: page.locator('span', { hasText: 'صافي الربح' }) })).toHaveCount(1);
    const netBefore = await amount(page, 'صافي الربح');
    const grossBefore = await amount(page, 'الربح الإجمالي');

    // Typed into the real form: a rent bill for today.
    await page.locator('.field').filter({ has: page.locator('span', { hasText: 'تاريخ الصرف' }) }).locator('input').fill(today());
    await page.locator('.field').filter({ has: page.locator('span', { hasText: 'النوع' }) }).locator('select').selectOption('rent');
    await page.locator('.field').filter({ has: page.locator('span', { hasText: 'المبلغ (ج.م)' }) }).last().locator('input').fill('500');
    await page.getByRole('button', { name: 'تسجيل المصروف' }).click();
    await expect(page.getByRole('status')).toContainText('اتسجل المصروف');

    // Gross is a margin and an expense has nothing to do with it; net is the result and it moves.
    await expect.poll(() => amount(page, 'الربح الإجمالي')).toBe(grossBefore);
    await expect.poll(() => amount(page, 'صافي الربح')).toBe(netBefore - 500);
    // The screen formats money for an Egyptian reader, so the digits come back Arabic-Indic. Reading
    // the row as a string would only ever pass on an ICU build that rendered Western digits — which
    // is the accident this suite exists to catch. Normalise it the way every other assertion does.
    const rentRow = page.locator('.kpi-table tbody tr').filter({ hasText: 'إيجار' }).first();
    await expect.poll(async () => digits(await rentRow.innerText())).toContain('500');
  });

  test('a purchase recorded in the form raises the average cost the screen reports', async ({ page }) => {
    const { warehouseName, product } = await seed();
    await openPurchases(page);
    const supplierName = `مورد النموذج ${Date.now().toString().slice(-6)}`;

    // The warehouse that holds the seeded item, by name — not by position, which depends on what
    // else the shared seed created.
    await page.locator('.field').filter({ has: page.locator('span', { hasText: 'المخزن' }) }).first().locator('select').selectOption({ label: warehouseName });
    await page.locator('.field').filter({ has: page.locator('span', { hasText: 'الصنف' }) }).locator('select').selectOption(product);
    await page.locator('input[placeholder="اسم المورد"]').fill(supplierName);
    await page.locator('.field').filter({ has: page.locator('span', { hasText: 'سعر الوحدة' }) }).locator('input').fill('250');
    await page.locator('.field').filter({ has: page.locator('span', { hasText: 'الكمية' }) }).locator('input').fill('10');
    await page.getByRole('button', { name: 'تسجيل المشترى' }).click();
    await expect(page.getByRole('status')).toContainText('اتسجل المشترى');

    const row = page.locator('.kpi-table tbody tr').filter({ hasText: supplierName }).first();
    await expect.poll(async () => digits(await row.innerText())).toContain('2500');
    /*
     * Weighted by quantity, over everything on the shelf — the opening 100 included.
     *
     * The seed opens with 100 sacks and then buys 100 more at 200, and an opening balance nobody
     * priced takes the first purchase's price by convention. So the 100 bought here at 250 sits
     * beside 200 sacks already averaging 200: (200×200 + 10×250) / 210 = 202.38 EGP.
     */
    await expect.poll(async () => digits(await page.getByRole('status').innerText())).toContain('202.38');
  });
});
