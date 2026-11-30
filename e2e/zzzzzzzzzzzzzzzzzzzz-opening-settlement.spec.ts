import {test,expect,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {selectSalesOption,submitLogin} from './helpers';
import {E2E_ADMIN} from './fixtures';

async function setup(page:Page){
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));const headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const user=(await (await page.request.get('/api/auth/me',{headers})).json()).user;
 const created=await page.request.post('/api/customers',{headers,data:{name:`عميل حماية الرصيد ${randomUUID()}`}});expect(created.status()).toBe(201);const customer=(await created.json()).customer;
 await page.getByRole('button',{name:'المبيعات',exact:true}).click();await page.getByText('تسجيل مديونية قديمة').click();
 await selectSalesOption(page,'تصفية أسماء المشترين للرصيد السابق',customer.id,'العميل للمديونية القديمة',customer.id);
 await page.getByRole('textbox',{name:'الرصيد القديم (ج.م)'}).fill('50');await page.getByRole('button',{name:'مراجعة المديونية'}).click();
 return {headers,user,customer};
}

test('رفض وسيط لأول مديونية يمنع وصول الطلب القديم بعد تحرير النموذج',async({page})=>{
 const {headers,user,customer}=await setup(page);let first:any;
 await page.route('**/api/sales/opening',async route=>{first=route.request().postDataJSON();await route.fulfill({status:400,body:'proxy error'});});
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();await expect(page.getByRole('alert')).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).toBeNull();
 const late=await page.request.post('/api/sales/opening',{headers,data:first});expect(late.status(),await late.text()).toBe(409);expect((await late.json()).code).toBe('REQUEST_CANCELLED');
 const statement=await (await page.request.get(`/api/sales/statement/${customer.id}`,{headers})).json();expect(statement.opening).toBeNull();
 await page.unroute('**/api/sales/opening');
 const next=page.waitForRequest(r=>new URL(r.url()).pathname==='/api/sales/opening'&&r.method()==='POST');
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();expect((await next).postDataJSON().id).not.toBe(first.id);
 await expect(page.getByRole('status').filter({hasText:'المديونية القديمة اتحفظت'})).toBeVisible();
 const saved=await (await page.request.get(`/api/sales/statement/${customer.id}`,{headers})).json();expect(saved.opening.amount).toBe(50);
});

test('لو المديونية وصلت قبل رفض الوسيط تبقى معلقة حتى تأكيد مطابق',async({page})=>{
 const {headers,user,customer}=await setup(page);let attempts=0;
 await page.route('**/api/sales/opening',async route=>{attempts++;if(attempts===1){const real=await route.fetch();expect(real.status()).toBe(201);await route.fulfill({status:400,body:'proxy error'});}else await route.continue();});
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();
 await expect(page.getByRole('heading',{name:'عملية محتاجة تأكيد'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
 await page.getByRole('button',{name:'تأكيد العملية'}).click();await expect(page.getByRole('status').filter({hasText:'اتأكدنا من العملية'})).toBeVisible();
 const statement=await (await page.request.get(`/api/sales/statement/${customer.id}`,{headers})).json();expect(statement.opening.amount).toBe(50);expect(statement.due).toBe(50);
});

test('فشل أو رد غير صالح لتسجيل الحاجز يبقي المديونية معلقة',async({page})=>{
 const {user}=await setup(page);
 await page.route('**/api/sales/opening',route=>route.fulfill({status:400,body:'proxy error'}));
 await page.route('**/api/sales/opening/settle-rejection',route=>route.fulfill({status:200,json:{ok:true,state:'cancelled',requestId:randomUUID()}}));
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();
 await expect(page.getByRole('heading',{name:'عملية محتاجة تأكيد'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
});

test('مديونية سجلها مكتب آخر ترفض الأولى بأمان دون تغيير الرصيد المسجل',async({page})=>{
 const {headers,user,customer}=await setup(page);
 const other=await page.request.post('/api/sales/opening',{headers,data:{id:randomUUID(),customerId:customer.id,amount:70}});expect(other.status()).toBe(201);
 const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sales/opening'&&r.request().method()==='POST');
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();expect((await response).status()).toBe(409);
 await expect(page.getByRole('alert')).toContainText('المديونية القديمة للعميل اتسجلت قبل كده');
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).toBeNull();
 const statement=await (await page.request.get(`/api/sales/statement/${customer.id}`,{headers})).json();expect(statement.opening.amount).toBe(70);expect(statement.due).toBe(70);
});

test('التبويب الآخر ينتظر تأكيد حاجز المديونية ثم يطلب تحديث الأرقام',async({page,context})=>{
 await setup(page);const second=await context.newPage();await second.goto('/');await second.getByRole('button',{name:'المبيعات',exact:true}).click();
 await expect(second.getByRole('button',{name:'تسجيل فاتورة',exact:true})).toBeVisible();
 let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),waiting=new Promise<void>(r=>started=r);
 await page.route('**/api/sales/opening',route=>route.fulfill({status:400,body:'proxy error'}));
 await page.route('**/api/sales/opening/settle-rejection',async route=>{started();await gate;await route.continue();});
 try {
  await page.getByRole('button',{name:'تأكيد وحفظ'}).click();await waiting;
  await expect(second.getByRole('heading',{name:'عملية محتاجة تأكيد'})).toBeVisible();
  await expect(second.getByRole('button',{name:'تسجيل فاتورة',exact:true})).toHaveCount(0);
  release();await expect(second.getByRole('heading',{name:'لازم نحدّث الأرقام الأول'})).toBeVisible();
  await second.getByRole('button',{name:'تحديث الأرقام'}).click();await expect(second.getByRole('button',{name:'تسجيل فاتورة',exact:true})).toBeVisible();
 }finally{release();await second.close();}
});

test('ضياع تأكيد حاجز المديونية يتعافى بعد إعادة التحميل',async({page})=>{
 const {headers,user,customer}=await setup(page);let first:any,attempt=0;
 await page.route('**/api/sales/opening',async route=>{attempt++;if(attempt===1){first=route.request().postDataJSON();await route.fulfill({status:400,body:'proxy error'});}else await route.continue();});
 await page.route('**/api/sales/opening/settle-rejection',async route=>{await route.fetch();await route.abort('failed');});
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
 const late=await page.request.post('/api/sales/opening',{headers,data:first});expect(late.status()).toBe(409);expect((await late.json()).code).toBe('REQUEST_CANCELLED');
 await page.unroute('**/api/sales/opening/settle-rejection');await page.reload();await page.getByRole('button',{name:'المبيعات',exact:true}).click();await page.getByRole('button',{name:'تأكيد العملية'}).click();
 await expect(page.getByRole('alert').filter({hasText:'اتأكدنا إن المديونية القديمة اتوقفت قبل الحفظ'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).toBeNull();await expect(page.getByRole('heading',{name:'لازم نحدّث الأرقام الأول'})).toBeVisible();
 const statement=await (await page.request.get(`/api/sales/statement/${customer.id}`,{headers})).json();expect(statement.opening).toBeNull();
});
