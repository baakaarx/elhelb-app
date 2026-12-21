import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {signInAsManager} from './helpers';
import {E2E_API,E2E_REPS,E2E_REP_PASSWORD} from './fixtures';

test('المهندس ينهي الزيارة بدون خانة تحصيل ولا يقدر يسجل دفعة',async({page})=>{
 const admin={Authorization:`Bearer ${process.env.E2E_ADMIN_TOKEN!}`};
 const auth=await page.request.post(`${E2E_API}/api/auth/login`,{data:{email:E2E_REPS[2].email,password:E2E_REP_PASSWORD}});expect(auth.ok()).toBeTruthy();
 const {token,user}=await auth.json();const rep={Authorization:`Bearer ${token}`};
 const customer=await page.request.post(`${E2E_API}/api/customers`,{headers:admin,data:{name:`عميل زيارة ${Date.now()}`,repId:user.id}});expect(customer.ok(),await customer.text()).toBeTruthy();
 const customerId=(await customer.json()).customer.id;
 const visit=await page.request.post(`${E2E_API}/api/visits/check-in`,{headers:rep,data:{id:randomUUID(),customerId,purpose:'visit',location:{lat:31.2,lng:29.91,accuracy:12}}});expect(visit.ok(),await visit.text()).toBeTruthy();
 await page.setViewportSize({width:420,height:850});await page.context().grantPermissions(['geolocation'],{origin:E2E_API});await page.context().setGeolocation({latitude:31.2,longitude:29.91,accuracy:12});
 await page.goto(`${E2E_API}/app/`);await page.getByPlaceholder('rep@company.com').fill(E2E_REPS[2].email);await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);await page.getByRole('button',{name:'دخول',exact:true}).click();
 await page.getByRole('button',{name:'إنهاء الزيارة',exact:true}).click();
 await page.getByPlaceholder('اتفقنا على توريد ٢٠ كرتونة الأسبوع القادم').fill('تمت المتابعة');
 await expect(page.locator('input[inputmode="decimal"]')).toHaveCount(0);
 const response=page.waitForResponse(r=>r.url().includes('/check-out')&&r.request().method()==='POST');
 await page.getByRole('button',{name:'إنهاء الزيارة وإرسال النتيجة'}).click();const done=await response;expect(done.ok(),await done.text()).toBeTruthy();expect(done.request().postDataJSON().amount).toBeNull();
});

