import {test,expect} from '@playwright/test';
import {submitLogin} from './helpers';
import {E2E_ADMIN} from './fixtures';

test('تحذير تعثر التنظيف يظهر للمدير ويختفي بعد نجاح المحاولة',async({page})=>{
 await page.route('**/socket.io/**',route=>route.abort());
 await page.routeWebSocket('**/socket.io/**',socket=>socket.close());
 let failed=true;
 await page.route('**/api/overview',async route=>{
  const upstream=await route.fetch();const body=await upstream.json();body.cleanupFailed=failed;await route.fulfill({response:upstream,json:body});
 });
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);
 await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const warning=page.getByRole('alert').filter({hasText:'تعذر إكمال تنظيف السجلات القديمة'});
 await expect(warning).toBeVisible();await expect(warning).toContainText('قد تبقى بيانات بعد مدة الاحتفاظ');
 await page.getByRole('button',{name:'فريق الميدان',exact:true}).click();await expect(warning).toBeVisible();
 failed=false;await page.getByRole('button',{name:'تحديث',exact:true}).click();await expect(warning).toHaveCount(0);
});
