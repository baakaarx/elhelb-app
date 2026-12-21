import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {signInAsManager} from './helpers';
import {E2E_API,E2E_REPS,E2E_REP_PASSWORD} from './fixtures';

test('فشل تحميل الطلبيات بعد تغيير الفلتر لا يعرض طلبية قديمة تحت الفلتر الجديد',async({page})=>{
 await signInAsManager(page);await page.locator('button.nav-item').filter({hasText:'الزيارات والتقارير'}).click();await page.getByRole('tab',{name:/الطلبيات/}).click();
 await expect(page.locator('.order-card').first()).toBeVisible();await page.route('**/api/orders?*',route=>route.abort());
 await page.locator('.orders-panel').getByRole('tab',{name:'الكل'}).click();await expect(page.locator('.orders-panel').getByRole('alert')).toBeVisible();
 await expect(page.locator('.order-card')).toHaveCount(0);await expect(page.getByText('مفيش طلبيات مسجلة لحد دلوقتي.')).toHaveCount(0);
 await page.unroute('**/api/orders?*');await page.locator('.orders-panel').getByRole('button',{name:'حاول تاني'}).click();await expect(page.locator('.order-card').first()).toBeVisible();
});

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

test('أزرار الترشيح وقائمة الأصناف على واجهة المهندس تستجيب وتحمي الخانات المطلوبة',async({page})=>{
 await page.setViewportSize({width:320,height:780});await page.goto(`${E2E_API}/app/`);
 await page.getByPlaceholder('rep@company.com').fill(E2E_REPS[1].email);await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);await page.getByRole('button',{name:'دخول',exact:true}).click();
 await page.getByRole('button',{name:'تسجيل طلبية'}).click();
 await page.getByRole('button',{name:'ابعت الطلبية للمكتب'}).click();await expect(page.getByText('اختار العميل من قائمتك الأول', {exact:false})).toBeVisible();
 await page.getByText('مزرعة الدلتا',{exact:true}).last().click();await page.getByRole('button',{name:'ابعت الطلبية للمكتب'}).click();await expect(page.getByText('اكتب ترشيحك والأصناف والكميات المطلوبة الأول.')).toBeVisible();
 await page.getByPlaceholder('مثال: ٢٠ مبيد حشري فرتاك').fill('٢٠ مبيد حشري فرتاك');
 await page.getByRole('button',{name:'إغلاق',exact:true}).click();await page.getByRole('tab',{name:'الزيارات'}).click();
 await page.getByRole('button',{name:'قائمة الأصناف اللي بنبيعها'}).click();await page.getByPlaceholder('مثال: يوريا أو شيكارة').fill('صنف غير موجود');
 await expect(page.getByText('مفيش صنف بالاسم ده في القائمة')).toBeVisible();await page.getByRole('button',{name:'إغلاق',exact:true}).click();
});
