import { test, expect, request, type Page } from '@playwright/test';
import { E2E_ADMIN, E2E_API } from './fixtures';

// Session tests sign out the global setup token. One fresh session is shared by this file to
// avoid exhausting the real login rate limit with one login per test.
let token: string;
test.beforeAll(async () => {
  const client = await request.newContext({ baseURL: E2E_API });
  const response = await client.post('/api/auth/login', { data: E2E_ADMIN });
  expect(response.ok()).toBeTruthy();
  token = (await response.json()).token;
  await client.dispose();
});
async function signIn(page: Page) {
  await page.addInitScript(value => window.localStorage.setItem('mandoub.token', value), token);
  await page.context().addCookies([{ name: 'mandoub_admin_session', value: token, url: 'http://127.0.0.1:5174' }]);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'خروج' })).toBeVisible();
}

test('رسالة الحقول المطلوبة والبريد غير الصحيح بالعربي', async ({ page }) => {
  await signIn(page);
  await page.getByRole('button', { name: /فريق الميدان/ }).click();
  await page.getByRole('button', { name: 'إنشاء حساب المهندس' }).click();
  const name = page.getByLabel('اسم المهندس');
  await expect.poll(() => name.evaluate((input: HTMLInputElement) => input.validationMessage)).toContain('البيانات المطلوبة');
  await name.fill('مهندس تجربة');
  const email = page.getByLabel('البريد الإلكتروني');
  await email.fill('bad-email');
  await page.getByRole('button', { name: 'إنشاء حساب المهندس' }).click();
  await expect.poll(() => email.evaluate((input: HTMLInputElement) => input.validationMessage)).toContain('بريدًا إلكترونيًا صحيحًا');
  await email.fill('good@example.test');
  await expect.poll(() => email.evaluate((input: HTMLInputElement) => input.validationMessage)).toBe('');
});

test('الأزرار والنماذج مناسبة للشاشات الصغيرة والجداول تتحرك داخلها', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  for (const tab of ['سجل الفريق', 'KPI', 'حسابات المكتب', 'فريق الميدان', 'الزيارات والتقارير']) {
    await page.getByRole('button', { name: tab, exact: tab !== 'الزيارات والتقارير' }).first().click();
    await expect(page.locator('main')).toBeVisible();
    const dimensions = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
    expect(dimensions.scroll, `عرض الشاشة في ${tab}`).toBeLessThanOrEqual(dimensions.width + 1);
  }
});

test('التصميم الجديد يحافظ على تنقل الموبايل وإظهار الصفحة النشطة', async ({ page }) => {
  await page.setViewportSize({width:390,height:844});
  await signIn(page);
  const nav=page.getByRole('navigation',{name:'التنقل الرئيسي'});
  await expect(page.getByText('اسحب القائمة للتنقل بين الصفحات')).toBeVisible();
  expect(await nav.evaluate(el=>el.scrollWidth > el.clientWidth)).toBe(true);
  await expect(nav.getByRole('button',{name:'مركز العمليات (GPS)'})).toHaveAttribute('aria-current','page');
  await nav.getByRole('button',{name:'سجل الفريق',exact:true}).click();
  await expect(page.getByRole('heading',{level:1,name:'سجل الفريق'})).toBeVisible();
  await expect(nav.getByRole('button',{name:'سجل الفريق',exact:true})).toHaveAttribute('aria-current','page');
  await nav.getByRole('button',{name:'هويتي',exact:true}).click();
  await expect(nav.getByRole('button',{name:'هويتي',exact:true})).toHaveAttribute('aria-current','page');
  const dimensions=await page.evaluate(()=>({width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth}));
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.width+1);
});

test('أزرار التعديل وكلمة المرور تفتح النماذج في الشاشة على الموبايل', async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  await signIn(page);
  const headers={'X-Mandoub-Token':token,'X-Mandoub-Client':'admin'};
  const send=async(path:string,data:object)=>{const r=await page.request.post(path,{headers,data});expect(r.ok(),await r.text()).toBeTruthy();return r.json();};
  const staff=(await send('/api/staff',{name:'حساب فتح نموذج',email:`staff-open-${Date.now()}@test.example`,password:'WarehousePassword123!',accessScope:'warehouse'})).user;
  await page.getByRole('button',{name:'حسابات المكتب',exact:true}).click();
  await page.locator('.staff-row').filter({hasText:staff.email}).getByRole('button',{name:'كلمة مرور جديدة'}).click();
  const staffForm=page.locator('form.panel').filter({has:page.getByRole('heading',{name:`كلمة مرور جديدة لـ ${staff.name}`})});
  await expect(staffForm).toBeInViewport();await expect(staffForm).toBeFocused();
  await staffForm.getByRole('button',{name:'إلغاء'}).click();

  await page.getByRole('button',{name:'فريق الميدان',exact:true}).click();
  const engineer=page.locator('.team-row').filter({hasText:'أحمد حسن'}).first();
  await engineer.getByRole('button',{name:'تعديل المنطقة'}).click();
  const region=page.locator('form.panel').filter({has:page.getByRole('heading',{name:'منطقة أحمد حسن'})});
  await expect(region).toBeInViewport();await expect(region).toBeFocused();
  await region.getByRole('button',{name:'إلغاء'}).click();
  await engineer.getByRole('button',{name:'كلمة المرور'}).click();
  const password=page.locator('.reveal-target').filter({has:page.getByRole('heading',{name:'كلمة مرور جديدة لـ أحمد حسن'})});
  await expect(password).toBeInViewport();await expect(password).toBeFocused();
  await password.getByLabel('كلمة المرور').fill('short');
  await password.getByRole('button',{name:'حفظ',exact:true}).click();
  await expect(password.getByRole('alert')).toContainText('١٠ أحرف على الأقل');
  await password.getByRole('button',{name:'إلغاء'}).click();
});

test('نجاح إنشاء حساب مكتب يظهر بوضوح لو فشل تحديث القائمة', async ({page}) => {
  await signIn(page);
  const headers={'X-Mandoub-Token':token,'X-Mandoub-Client':'admin'};
  const email=`staff-refresh-${Date.now()}@test.example`;
  await page.getByRole('button',{name:'حسابات المكتب',exact:true}).click();
  await expect(page.getByRole('heading',{name:'الحسابات'})).toBeVisible();
  await page.getByLabel('الاسم',{exact:true}).fill('حساب اختبار التحديث');
  await page.getByLabel('البريد الإلكتروني').fill(email);
  await page.getByLabel('كلمة المرور',{exact:true}).fill('PasswordForStaff123!');
  await page.route('**/api/staff',route=>route.request().method()==='GET'?route.abort('failed'):route.continue());
  await page.getByRole('button',{name:'إنشاء الحساب'}).click();
  await expect(page.locator('.ok-text[role=status]')).toContainText('اتعمل حساب');
  await expect(page.getByRole('alert')).toContainText('الحساب اتعمل، لكن القائمة ما اتحدّثتش');
  await page.unroute('**/api/staff');
  const data=await (await page.request.get('/api/staff',{headers})).json();
  expect(data.staff.filter((user:{email:string})=>user.email===email)).toHaveLength(1);
});

test('الانتقال من أولويات العمل يفتح الصفحة من بدايتها', async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  await signIn(page);
  await page.getByRole('button',{name:'المساعد الذكي',exact:true}).click();
  await page.getByText('أولويات الشغل الحالية').click();
  await page.getByRole('button',{name:'افتح الطلبيات والزيارات'}).click();
  await expect(page.getByRole('heading',{level:1,name:'الزيارات والتقارير'})).toBeInViewport();
  await expect(page.locator('header.topbar')).toBeFocused();
});

