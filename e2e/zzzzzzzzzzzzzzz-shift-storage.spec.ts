import { test, expect } from '@playwright/test';
import { E2E_ADMIN,E2E_API,E2E_REP_PASSWORD } from './fixtures';

test('استعادة التتبع على الويب تحفظ الوردية حيث يقرأها التطبيق وفي التبويب نفسه',async({page,context})=>{
 await context.grantPermissions(['geolocation'],{origin:E2E_API});
 await context.setGeolocation({latitude:31.2,longitude:29.9,accuracy:8});
 const email=`shift-storage-${Date.now()}@example.test`;
 const admin=await page.request.post(`${E2E_API}/api/auth/login`,{data:E2E_ADMIN});expect(admin.ok()).toBeTruthy();
 const created=await page.request.post(`${E2E_API}/api/reps`,{headers:{Authorization:`Bearer ${(await admin.json()).token}`},data:{name:'مهندس اختبار حفظ الوردية',email,password:E2E_REP_PASSWORD,region:'الإسكندرية'}});expect(created.ok(),await created.text()).toBeTruthy();
 const rep=await page.request.post(`${E2E_API}/api/auth/login`,{data:{email,password:E2E_REP_PASSWORD}});expect(rep.ok()).toBeTruthy();
 const started=await page.request.post(`${E2E_API}/api/shifts/start`,{headers:{Authorization:`Bearer ${(await rep.json()).token}`},data:{consentVersion:'1.0',location:{lat:31.2,lng:29.9,accuracy:8},deviceId:`shift-test-${Date.now()}`}});expect(started.ok(),await started.text()).toBeTruthy();
 await page.setViewportSize({width:420,height:850});await page.goto(`${E2E_API}/app/`);
 await page.getByPlaceholder('rep@company.com').fill(email);await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);
 await page.getByRole('button',{name:'دخول',exact:true}).click();await expect(page.getByRole('button',{name:'تسجيل طلبية'})).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>sessionStorage.getItem('mandoub_active_shift')),{timeout:12000}).toBeTruthy();
 const saved=await page.evaluate(()=>JSON.parse(sessionStorage.getItem('mandoub_tracking_binding_v1') || 'null'));
 expect(saved).toMatchObject({version:1,shiftId:(await started.json()).shift.id,ownerId:(await created.json()).user.id});
 expect(await page.evaluate(()=>localStorage.getItem('mandoub_active_shift'))).toBeNull();
 expect(await page.evaluate(()=>localStorage.getItem('mandoub_tracking_binding_v1'))).toBeNull();
 const other=await context.newPage();await other.goto(`${E2E_API}/privacy`);
 expect(await other.evaluate(()=>sessionStorage.getItem('mandoub_active_shift'))).toBeNull();
 expect(await other.evaluate(()=>sessionStorage.getItem('mandoub_tracking_binding_v1'))).toBeNull();await other.close();
});
