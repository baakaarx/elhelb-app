import {test,expect,request} from '@playwright/test';
import {signInAsManager} from './helpers';
import {E2E_ADMIN, E2E_API} from './fixtures';
import {randomUUID} from 'node:crypto';

test('تغيير كلمة مرور حساب المخازن وإيقافه وإعادة تفعيله من الواجهة',async({page})=>{
 await signInAsManager(page);
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));
 const headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const email=`staff-controls-${Date.now()}@test.example`,oldPassword='WarehousePassword123!',newPassword='NewWarehousePassword123!';
 const created=await page.request.post('/api/staff',{headers,data:{name:'حساب أزرار اختبار',email,password:oldPassword,accessScope:'warehouse'}});
 expect(created.status(),await created.text()).toBe(201);
 await page.getByRole('button',{name:'حسابات المكتب',exact:true}).click();
 const row=page.locator('.staff-row').filter({hasText:email});await row.getByRole('button',{name:'كلمة مرور جديدة'}).click();
 const form=page.locator('form.panel').filter({has:page.getByLabel('كلمة المرور الجديدة')});
 // The owner now proves the password it is signed in with before replacing another account's —
 // the field is required, so the form cannot be submitted without it.
 await form.getByLabel('كلمة المرور الحالية بتاعتك').fill(E2E_ADMIN.password);
 await form.getByLabel('كلمة المرور الجديدة').fill(newPassword);await form.getByRole('button',{name:'حفظ كلمة المرور'}).click();
 await expect(page.locator('.ok-text[role=status]')).toContainText('تم تحديث حساب');
 const api=await request.newContext({baseURL:E2E_API});
 const login=(password:string)=>api.post('/api/auth/login',{data:{email,password}});
 expect((await login(oldPassword)).status()).toBe(401);expect((await login(newPassword)).status()).toBe(200);
 await row.getByRole('button',{name:'إيقاف الحساب'}).click();await expect(row).toContainText('موقوف');
 expect((await login(newPassword)).status()).toBe(401);
 await row.getByRole('button',{name:'تفعيل الحساب'}).click();await expect(row).toContainText('شغال');
 expect((await login(newPassword)).status()).toBe(200);await api.dispose();
});

test('تغيير الشهر بسرعة لا يعرض أرقام شهر قديم تحت الشهر الجديد',async({page})=>{
 await signInAsManager(page);await page.getByRole('button',{name:'سجل الفريق',exact:true}).click();
 const select=page.getByLabel('الشهر',{exact:true});await expect(page.locator('section.page').getByRole('button',{name:'تحديث',exact:true})).toBeEnabled();
 const months=await select.locator('option').evaluateAll(options=>options.map(o=>(o as HTMLOptionElement).value));
 let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),waiting=new Promise<void>(r=>started=r);
 await page.route('**/api/monthly?*',async route=>{
   const month=new URL(route.request().url()).searchParams.get('month');
   if(month===months[1]){const response=await route.fetch();started();await gate;await route.fulfill({response});}
   else await route.continue();
 });
 await select.selectOption(months[1]);await waiting;await select.selectOption(months[2]);
 await expect(page.getByRole('heading',{name:new RegExp(`سجل ${months[2]}`)})).toBeVisible();
 release();await page.waitForTimeout(300);
 await expect(page.getByRole('heading',{name:new RegExp(`سجل ${months[2]}`)})).toBeVisible();
 await expect(page.getByText(new RegExp(`البيانات حتى ${months[2]}`))).toBeVisible();
 await page.unroute('**/api/monthly?*');
 await page.route('**/api/monthly?*',route=>route.abort());await select.selectOption(months[3]);
 await expect(page.getByRole('alert')).toBeVisible();await expect(page.locator('.stats')).toHaveCount(0);
});

test('تغيير فترة المؤشرات بسرعة لا يستبدلها برد قديم',async({page})=>{
 await signInAsManager(page);await page.getByRole('button',{name:'KPI',exact:true}).click();
 await expect(page.locator('section.page').getByRole('button',{name:'تحديث',exact:true})).toBeEnabled();
 let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),waiting=new Promise<void>(r=>started=r);
 let count=0;
 await page.route('**/api/kpis?*',async route=>{
  if(++count===1){const response=await route.fetch();started();await gate;const json=await response.json();json.rows=json.rows.map((r:any)=>({...r,name:'رد قديم لا يجب عرضه'}));await route.fulfill({response,json});}
  else await route.continue();
 });
 await page.getByRole('button',{name:'اليوم',exact:true}).click();await waiting;
 await page.getByRole('button',{name:'٣٠ يوم',exact:true}).click();
 await expect(page.locator('section.page').getByRole('button',{name:'تحديث',exact:true})).toBeEnabled();
 release();await page.waitForTimeout(300);await expect(page.getByText('رد قديم لا يجب عرضه')).toHaveCount(0);
 await page.unroute('**/api/kpis?*');await page.route('**/api/kpis?*',route=>route.abort());
 await page.getByRole('button',{name:'٧ أيام',exact:true}).click();await expect(page.getByRole('alert')).toBeVisible();await expect(page.locator('.stats')).toHaveCount(0);
});

