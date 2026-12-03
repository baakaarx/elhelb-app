import {test,expect,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {submitLogin} from './helpers';
import {E2E_ADMIN} from './fixtures';

async function setup(page:Page){
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));const headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const user=(await (await page.request.get('/api/auth/me',{headers})).json()).user;
 const customer=(await (await page.request.post('/api/customers',{headers,data:{name:`عميل حماية الدفعة ${randomUUID()}`}})).json()).customer;
 expect((await page.request.post('/api/sales/opening',{headers,data:{id:randomUUID(),customerId:customer.id,amount:100}})).status()).toBe(201);
 await page.getByRole('button',{name:'المبيعات',exact:true}).click();
 await page.getByLabel('تصفية أسماء المشترين للدفعة').fill(customer.id);
 // The directory is paged and sorted by name; a new customer is not on page one. An operator
 // has to search, and so does the test — otherwise it waits for an option that never arrives.
 const receiptCustomer = page.getByRole('combobox',{name:'العميل (الدفعة)',exact:true});
 await expect(receiptCustomer.locator(`option[value="${customer.id}"]`)).toHaveCount(1,{timeout:15000});
 await receiptCustomer.selectOption(customer.id);
 await page.getByRole('textbox',{name:'المبلغ (ج.م)',exact:true}).fill('50');
 await page.getByRole('button',{name:'مراجعة الدفعة'}).click();
 return {headers,user,customer};
}

test('رفض وسيط للمحاولة الأولى لا يسمح للدفعة القديمة بالوصول بعد تحرير النموذج',async({page})=>{
 const {headers,user,customer}=await setup(page);let first:any;
 await page.route('**/api/sales/receipts',async route=>{first=route.request().postDataJSON();await route.fulfill({status:400,body:'proxy error'});});
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();
 await expect(page.getByRole('alert')).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).toBeNull();
 const late=await page.request.post('/api/sales/receipts',{headers,data:first});
 expect(late.status(),await late.text()).toBe(409);expect((await late.json()).code).toBe('REQUEST_CANCELLED');
 const statement=await (await page.request.get(`/api/sales/statement/${customer.id}`,{headers})).json();expect(statement.due).toBe(100);
 await page.unroute('**/api/sales/receipts');
 // An explicit new confirmation, even with identical values, gets a fresh identity.
 const next=page.waitForRequest(r=>new URL(r.url()).pathname==='/api/sales/receipts'&&r.method()==='POST');
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();
 expect((await next).postDataJSON().id).not.toBe(first.id);
 await expect(page.getByRole('status').filter({hasText:'الدفعة اتحفظت'})).toBeVisible();
});

test('لو الدفعة وصلت قبل رفض الوسيط تبقى معلقة حتى التأكيد المطابق',async({page})=>{
 const {headers,user,customer}=await setup(page);let attempts=0;
 await page.route('**/api/sales/receipts',async route=>{attempts++;if(attempts===1){const real=await route.fetch();expect(real.status()).toBe(201);await route.fulfill({status:400,body:'proxy error'});}else await route.continue();});
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();
 await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();
 await expect(page.getByRole('heading',{name:'عملية محتاجة تأكيد'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
 await page.getByRole('button',{name:'تأكيد العملية'}).click();
 await expect(page.getByRole('status').filter({hasText:'اتأكدنا من العملية'})).toBeVisible();
 const statement=await (await page.request.get(`/api/sales/statement/${customer.id}`,{headers})).json();expect(statement.due).toBe(50);expect(statement.receipts).toHaveLength(1);
});

test('فشل تسجيل حاجز الدفعة لا يسمح بمحو الطلب غير المؤكد',async({page})=>{
 const {user}=await setup(page);
 await page.route('**/api/sales/receipts',route=>route.fulfill({status:400,body:'proxy error'}));
 await page.route('**/api/sales/receipts/settle-rejection',route=>route.fulfill({status:503,json:{error:'unavailable'}}));
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();
 await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();
 await expect(page.getByRole('heading',{name:'عملية محتاجة تأكيد'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
});

test('تأكيد الحاجز المفقود يتعافى بإعادة المراجعة دون تسجيل الدفعة',async({page})=>{
 const {headers,user,customer}=await setup(page);let first:any,attempt=0;
 await page.route('**/api/sales/receipts',async route=>{attempt++;if(attempt===1){first=route.request().postDataJSON();await route.fulfill({status:400,body:'proxy error'});}else await route.continue();});
 await page.route('**/api/sales/receipts/settle-rejection',async route=>{await route.fetch();await route.abort('failed');});
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();
 await expect(page.getByRole('heading',{name:'عملية محتاجة تأكيد'})).toBeVisible();
 await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
 const late=await page.request.post('/api/sales/receipts',{headers,data:first});expect(late.status()).toBe(409);expect((await late.json()).code).toBe('REQUEST_CANCELLED');
 await page.unroute('**/api/sales/receipts/settle-rejection');
 await page.reload();await page.getByRole('button',{name:'المبيعات',exact:true}).click();await page.getByRole('button',{name:'تأكيد العملية'}).click();
 await expect(page.getByRole('alert').filter({hasText:'اتأكدنا إن الدفعة اتوقفت قبل الحفظ'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).toBeNull();
 await expect(page.getByRole('heading',{name:'لازم نحدّث الأرقام الأول'})).toBeVisible();
 const statement=await (await page.request.get(`/api/sales/statement/${customer.id}`,{headers})).json();expect(statement.due).toBe(100);expect(statement.receipts).toHaveLength(0);
});
