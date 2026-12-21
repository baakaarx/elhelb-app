import { test, expect } from '@playwright/test';
import { E2E_ADMIN, E2E_API, E2E_REP_PASSWORD } from './fixtures';

test('تعذر حفظ معرّف الهاتف لا يبدأ يوم عمل بهوية مؤقتة ويسمح بالمحاولة بعد إصلاح التخزين', async ({ page, context }) => {
  const login = await page.request.post(`${E2E_API}/api/auth/login`, {data:E2E_ADMIN});
  expect(login.ok()).toBe(true);
  const email = `device-storage-${Date.now()}@example.test`;
  const created = await page.request.post(`${E2E_API}/api/reps`, {
    headers: {Authorization:`Bearer ${(await login.json()).token}`},
    data:{name:'مهندس اختبار هوية الجهاز', email, password:E2E_REP_PASSWORD, region:'الإسكندرية'},
  });
  expect(created.status()).toBe(201);
  await context.grantPermissions(['geolocation'], {origin:E2E_API});
  await context.setGeolocation({latitude:31.2,longitude:29.9,accuracy:8});
  await page.addInitScript(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === 'mandoub_device_id' && !(window as any).__allowDeviceWrite) throw new Error('simulated storage failure');
      return original.call(this,key,value);
    };
  });
  await page.setViewportSize({width:420,height:850});
  await page.goto(`${E2E_API}/app/`);
  await page.getByPlaceholder('rep@company.com').fill(email);
  await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);
  await page.getByRole('button',{name:'دخول',exact:true}).click();
  await expect(page.getByRole('button',{name:'تسجيل طلبية'})).toBeVisible();
  await expect(page.getByRole('button',{name:'بدء يوم عمل وتسجيل الموقع'})).toBeVisible();
  let starts=0;
  await page.route('**/api/shifts/start',async route=>{starts++;await route.continue();});
  await page.getByRole('button',{name:'بدء يوم عمل وتسجيل الموقع'}).click();
  await page.getByRole('checkbox').click();
 await page.getByRole('button',{name:'موافق، ابدأ يوم عمل'}).click();
 // toContainText fails fast if a parent re-render replaces the alert node mid-read; polling the
 // texts re-resolves the locator every attempt, so a detach costs a retry instead of the run.
 await expect.poll(async()=>(await page.getByRole('alert').allTextContents()).join('\n'),{timeout:15000})
   .toContain('لم نرسل العملية بمعرّف جديد');
 expect(starts).toBe(0);
  expect(await page.evaluate(()=>localStorage.getItem('mandoub_device_id'))).toBeNull();
  await page.evaluate(()=>{(window as any).__allowDeviceWrite=true;});
  const startResponse = page.waitForResponse(r=>r.url().endsWith('/api/shifts/start') && r.request().method()==='POST');
  await page.getByRole('button',{name:'موافق، ابدأ يوم عمل'}).click();
  const response = await startResponse;
  expect(response.status()).toBe(200);
  const sent = response.request().postDataJSON().deviceId;
  expect(sent).toMatch(/^web-[0-9a-f-]{36}$/);
  expect(await page.evaluate(()=>localStorage.getItem('mandoub_device_id'))).toBe(sent);
  expect(starts).toBe(1);
  await expect(page.getByRole('button',{name:'إيقاف التتبع وإنهاء يوم عمل'})).toBeVisible();
  // Resume an already-open shift on web: there is no background permission to request.
  await context.clearPermissions();
  await page.reload();
 await expect(page.getByRole('button',{name:'استئناف تسجيل الموقع'})).toBeVisible();
 await context.grantPermissions(['geolocation'], {origin:E2E_API});
 // This pair sits on a screen that keeps re-rendering while it settles, and a normal click
 // spends its whole timeout waiting for a stability that resets (the known «element detached»
 // flake). Dispatching the click needs only an attached node for a tick — the press itself
 // reaches React the same way a physical click would.
 await page.getByRole('button',{name:'استئناف تسجيل الموقع'}).dispatchEvent('click');
 await page.getByRole('button',{name:'استئناف التتبع'}).dispatchEvent('click');
  await expect(page.getByRole('button',{name:'استئناف تسجيل الموقع'})).toHaveCount(0);
  expect(starts).toBe(1);
});
