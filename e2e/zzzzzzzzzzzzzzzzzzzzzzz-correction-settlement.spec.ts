import {test,expect,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {selectSalesOption,submitLogin} from './helpers';
import {E2E_ADMIN} from './fixtures';

async function setup(page:Page,type:'sale'|'receipt'='sale'){
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token')),headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const user=(await (await page.request.get('/api/auth/me',{headers})).json()).user;
 const post=async(path:string,data:object)=>{const r=await page.request.post(path,{headers,data});expect(r.status(),await r.text()).toBe(201);return r.json();};
 const customer=(await post('/api/customers',{name:`عميل حماية التصحيح ${randomUUID()}`})).customer;
 const warehouse=(await post('/api/warehouse/warehouses',{name:`مخزن حماية التصحيح ${randomUUID()}`})).warehouse;
 const product=(await post('/api/warehouse/products',{name:`صنف حماية التصحيح ${randomUUID()}`,category:'other',unit:'عبوة'})).product;
 await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:product.id,toWarehouseId:warehouse.id,qty:10});
 const sale=randomUUID();await post('/api/sales',{id:sale,customerId:customer.id,warehouseId:warehouse.id,paid:30,lines:[{productId:product.id,qty:2,price:50}]});
 const receipt=randomUUID();await post('/api/sales/receipts',{id:receipt,customerId:customer.id,amount:20});
 await page.getByRole('button',{name:'المبيعات',exact:true}).click();await selectSalesOption(page,'بحث عن عميل لمراجعة الحساب',customer.id,'العميل لمراجعة الحساب',customer.id);await page.getByRole('button',{name:'عرض الحساب'}).click();
 const statement=page.getByLabel('حساب العميل');
 if(type==='sale'){
  await statement.locator('summary').first().click();await statement.getByRole('button',{name:'تصحيح أو تسجيل مرتجع'}).click();
  await page.getByRole('textbox',{name:`كمية إضافية لتصحيح البيع - ${product.name}`}).fill('0.5');await page.getByRole('textbox',{name:`كمية تضاف للمخزن الآن - ${product.name}`}).fill('0.5');await page.getByRole('combobox',{name:`حالة البضاعة - ${product.name}`}).selectOption('returned');
 }else{
  await statement.getByRole('button',{name:'تصحيح الدفعة'}).click();await page.getByRole('combobox',{name:'حالة المبلغ'}).selectOption('refund');await page.getByRole('textbox',{name:'المبلغ المصحح (ج.م)'}).fill('5');
 }
 await page.getByRole('textbox',{name:'سبب التصحيح'}).fill('سبب موثق لتجربة التصحيح');await page.getByRole('button',{name:'مراجعة التصحيح'}).click();
 return {headers,user,customer,warehouse,product,type,target:type==='sale'?sale:receipt};
}
async function detail(page:Page,headers:Record<string,string>,type:string,target:string){return (await (await page.request.get(`/api/sales/corrections/${type}/${target}`,{headers})).json());}

test('رفض أول تصحيح يمنع الطلب المتأخر ويسمح بطلب جديد برقم مختلف',async({page})=>{
 const {headers,user,warehouse,product,type,target}=await setup(page);let first:any;const routePath=`**/api/sales/corrections/${type}/${target}`;
 await page.route(routePath,async route=>{first=route.request().postDataJSON();await route.fulfill({status:400,body:'proxy error'});});
 await page.getByRole('button',{name:'تأكيد التصحيح'}).click();await expect(page.getByRole('alert')).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).toBeNull();
 const late=await page.request.post(`/api/sales/corrections/${type}/${target}`,{headers,data:first});expect(late.status(),await late.text()).toBe(409);expect((await late.json()).code).toBe('REQUEST_CANCELLED');
 let d=await detail(page,headers,type,target);expect(d.revision).toBe(0);expect(d.balancePiasters).toBe(5000);
 let overview=await (await page.request.get('/api/sales/overview',{headers})).json();expect(overview.stock.find((x:{warehouseId:string;productId:string})=>x.warehouseId===warehouse.id&&x.productId===product.id).qty).toBe(8);
 await page.unroute(routePath);
 // The pending panel unmounts the correction form, so re-enter and review the values.
 await page.getByRole('textbox',{name:`كمية إضافية لتصحيح البيع - ${product.name}`}).fill('0.5');await page.getByRole('textbox',{name:`كمية تضاف للمخزن الآن - ${product.name}`}).fill('0.5');await page.getByRole('combobox',{name:`حالة البضاعة - ${product.name}`}).selectOption('returned');await page.getByRole('textbox',{name:'سبب التصحيح'}).fill('سبب موثق لتجربة التصحيح');await page.getByRole('button',{name:'مراجعة التصحيح'}).click();
 const next=page.waitForRequest(r=>new URL(r.url()).pathname===`/api/sales/corrections/${type}/${target}`&&r.method()==='POST');await page.getByRole('button',{name:'تأكيد التصحيح'}).click();expect((await next).postDataJSON().id).not.toBe(first.id);
 await expect(page.getByRole('status').filter({hasText:'التصحيح اتحفظ'})).toBeVisible();d=await detail(page,headers,type,target);expect(d.revision).toBe(1);expect(d.balancePiasters).toBe(2500);
 overview=await (await page.request.get('/api/sales/overview',{headers})).json();expect(overview.stock.find((x:{warehouseId:string;productId:string})=>x.warehouseId===warehouse.id&&x.productId===product.id).qty).toBe(8.5);
});

test('لو تصحيح الدفعة وصل قبل رفض الوسيط يبقى معلقًا حتى تأكيد مطابق',async({page})=>{
 const {headers,user,type,target}=await setup(page,'receipt');let first=true;
 await page.route(`**/api/sales/corrections/${type}/${target}`,async route=>{if(first){first=false;const real=await route.fetch();expect(real.status()).toBe(201);await route.fulfill({status:400,body:'proxy error'});}else await route.continue();});
 await page.getByRole('button',{name:'تأكيد التصحيح'}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
 await page.getByRole('button',{name:'تأكيد العملية'}).click();await expect(page.getByRole('status').filter({hasText:'اتأكدنا من العملية'})).toBeVisible();const d=await detail(page,headers,type,target);expect(d.revision).toBe(1);expect(d.balancePiasters).toBe(5500);expect(d.cashRemaining).toBe(1500);
});

test('رد حاجز غير مطابق يبقي التصحيح محفوظًا',async({page})=>{
 const {user,type,target}=await setup(page);await page.route(`**/api/sales/corrections/${type}/${target}`,route=>route.fulfill({status:400,body:'proxy error'}));
 await page.route('**/api/sales/corrections/settle-rejection',route=>route.fulfill({status:200,json:{ok:true,state:'cancelled',requestId:randomUUID()}}));
 await page.getByRole('button',{name:'تأكيد التصحيح'}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
});

test('فقد رد حاجز التصحيح يتعافى بعد إعادة التحميل',async({page})=>{
 const {headers,user,type,target}=await setup(page);let first:any,attempt=0;
 await page.route(`**/api/sales/corrections/${type}/${target}`,async route=>{attempt++;if(attempt===1){first=route.request().postDataJSON();await route.fulfill({status:400,body:'proxy error'});}else await route.continue();});
 await page.route('**/api/sales/corrections/settle-rejection',async route=>{await route.fetch();await route.abort('failed');});
 await page.getByRole('button',{name:'تأكيد التصحيح'}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
 const late=await page.request.post(`/api/sales/corrections/${type}/${target}`,{headers,data:first});expect(late.status()).toBe(409);expect((await late.json()).code).toBe('REQUEST_CANCELLED');
 await page.unroute('**/api/sales/corrections/settle-rejection');await page.reload();await page.getByRole('button',{name:'المبيعات',exact:true}).click();await page.getByRole('button',{name:'تأكيد العملية'}).click();
 await expect(page.getByRole('alert').filter({hasText:'اتأكدنا إن التصحيح اتوقف قبل الحفظ'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).toBeNull();await expect(page.getByRole('heading',{name:'لازم نحدّث الأرقام الأول'})).toBeVisible();
 expect((await detail(page,headers,type,target)).revision).toBe(0);
});
