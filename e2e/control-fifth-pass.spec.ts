import {test,expect} from '@playwright/test';
import {signInAsManager} from './helpers';

test('تعذر تحميل سجل الزيارات لا يظهر كأنه سجل فارغ ويمكن إعادة المحاولة',async({page})=>{
 await signInAsManager(page);await page.route('**/api/visits',route=>route.abort());
 await page.locator('button.nav-item').filter({hasText:'الزيارات والتقارير'}).click();
 await expect(page.getByRole('alert')).toBeVisible();await expect(page.getByText('لا توجد زيارات بهذه الفلاتر بعد.')).toHaveCount(0);
 await page.unroute('**/api/visits');await page.getByRole('button',{name:'إعادة تحميل الزيارات'}).click();await expect(page.locator('.report').first()).toBeVisible();
});

test('تغيير منطقة وكلمة مرور مهندس يظهر نتيجة الحفظ في موضعها',async({page})=>{
 await page.setViewportSize({width:390,height:844});await signInAsManager(page);
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));const headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const email=`field-controls-${Date.now()}@test.example`, password='FieldPassword123!',newPassword='FieldNewPassword123!';
 const response=await page.request.post('/api/reps',{headers,data:{name:'مهندس فحص النتيجة',email,password,region:'منطقة البداية'}});expect(response.status(),await response.text()).toBe(201);
 await page.getByRole('button',{name:'فريق الميدان',exact:true}).click();const row=page.locator('.team-row').filter({hasText:'مهندس فحص النتيجة'});await row.getByRole('button',{name:'تعديل المنطقة'}).click();
 await page.getByLabel('المنطقة الجديدة').fill('منطقة جديدة');await page.getByRole('button',{name:'حفظ المنطقة'}).click();
 await expect(page.getByRole('status').filter({hasText:'تم تحديث منطقة'})).toBeInViewport();await expect(row).toContainText('منطقة جديدة');
 await row.getByRole('button',{name:'كلمة المرور'}).click();const panel=page.locator('.panel').filter({has:page.getByRole('heading',{name:'كلمة مرور جديدة لـ مهندس فحص النتيجة'})});
 await panel.getByLabel('كلمة المرور').fill(newPassword);await panel.getByRole('button',{name:'حفظ',exact:true}).click();
 await expect(page.getByRole('status').filter({hasText:'تم تغيير كلمة مرور'})).toBeInViewport();
 const login=await page.request.post('/api/auth/login',{data:{email,password:newPassword}});expect(login.ok(),await login.text()).toBeTruthy();
});
