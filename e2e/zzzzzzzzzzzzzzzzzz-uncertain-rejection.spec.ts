import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { submitLogin } from './helpers';
import { E2E_ADMIN } from './fixtures';

async function manager(page:Page){
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);
 await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));
 const headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const user=(await (await page.request.get('/api/auth/me',{headers})).json()).user;
 const post=async(path:string,data:object)=>{const r=await page.request.post(path,{headers,data});expect(r.status(),await r.text()).toBe(201);return r.json();};
 return {headers,user,post};
}

test('رفض إعادة تأكيد الدفعة لا يمحو طلبا قديما يمكن أن يصل متأخرا',async({page})=>{
 const {headers,user,post}=await manager(page);
 const suffix=Date.now();
 const customer=(await post('/api/customers',{name:`عميل طلب متأخر ${suffix}`})).customer;
 const warehouse=(await post('/api/warehouse/warehouses',{name:`مخزن الدفعة المتأخرة ${suffix}`})).warehouse;
 const product=(await post('/api/warehouse/products',{name:`صنف الدفعة المتأخرة ${suffix}`,category:'other',unit:'عبوة'})).product;
 await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:product.id,toWarehouseId:warehouse.id,qty:10});
 await post('/api/sales/opening',{id:randomUUID(),customerId:customer.id,amount:100});
 await page.getByRole('button',{name:'المبيعات',exact:true}).click();
 await page.getByLabel('تصفية أسماء المشترين للدفعة').fill(customer.id);
 // The directory is paged and sorted by name; a new customer is not on page one. An operator
 // has to search, and so does the test — otherwise it waits for an option that never arrives.
 const receiptCustomer = page.getByRole('combobox',{name:'العميل (الدفعة)',exact:true});
 await expect(receiptCustomer.locator(`option[value="${customer.id}"]`)).toHaveCount(1,{timeout:15000});
 await receiptCustomer.selectOption(customer.id);
 await page.getByRole('textbox',{name:'المبلغ (ج.م)',exact:true}).fill('50');
 let first:any;let attempts=0;
 await page.route('**/api/sales/receipts',async route=>{
  attempts++;if(attempts===1){first=route.request().postDataJSON();await route.abort('failed');}
  else await route.continue();
 });
 await page.getByRole('button',{name:'مراجعة الدفعة'}).click();await page.getByRole('button',{name:'تأكيد وحفظ'}).click();
 await expect(page.getByRole('heading',{name:'عملية محتاجة تأكيد'})).toBeVisible();
 const key=`mandoub.sales.pending.${user.id}`,original=await page.evaluate(k=>localStorage.getItem(k),key);
 // Another office receives 80 first, leaving too little for the retry. The real server rejects it.
 await post('/api/sales/receipts',{id:randomUUID(),customerId:customer.id,amount:80});
 const retry=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sales/receipts' && r.request().method()==='POST');
 await page.getByRole('button',{name:'تأكيد العملية'}).click();expect((await retry).status()).toBe(409);
 await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية السابقة'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBe(original);
 await page.reload();await page.getByRole('button',{name:'المبيعات',exact:true}).click();
 await expect(page.getByRole('heading',{name:'عملية محتاجة تأكيد'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBe(original);
 // A subsequent real invoice restores sufficient debt. Deliver the delayed original request.
 await post('/api/sales',{id:randomUUID(),customerId:customer.id,warehouseId:warehouse.id,paid:0,lines:[{productId:product.id,qty:1,price:100}]});
 const late=await page.request.post('/api/sales/receipts',{headers,data:first});expect(late.status(),await late.text()).toBe(201);
 await page.getByRole('button',{name:'تأكيد العملية'}).click();
 await expect(page.getByRole('status').filter({hasText:'اتأكدنا من العملية'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBeNull();
 const overview=await (await page.request.get('/api/sales/overview',{headers})).json();
 expect(overview.debtors.find((x:{id:string})=>x.id===customer.id).due).toBe(70);
});

test('رفض إعادة تأكيد صنف المخزن لا يمحو طلبا قديما يمكن أن يصل متأخرا',async({page})=>{
 const {headers,user,post}=await manager(page);
 const warehouse=(await post('/api/warehouse/warehouses',{name:`مخزن طلب متأخر ${Date.now()}`})).warehouse;
 await page.getByRole('button',{name:'المخازن',exact:true}).click();await page.getByRole('combobox',{name:'المخزن',exact:true}).selectOption(warehouse.id);
 const name=`صنف طلب متأخر ${Date.now()}`;
 await page.getByLabel('اسم الصنف').fill(name);await page.getByLabel('الوحدة',{exact:true}).fill('عبوة');await page.getByLabel('الرصيد الافتتاحي للمخزن المحدد').fill('120');
 let first:any;let attempts=0;
 await page.route('**/api/warehouse/stock-items',async route=>{
  attempts++;if(attempts===1){first=route.request().postDataJSON();await route.abort('failed');}
  else await route.continue();
 });
 await page.getByRole('button',{name:'إضافة صنف'}).click();
 await expect(page.getByRole('button',{name:'التأكد من الحركة المعلقة'})).toBeVisible();
 const key=`mandoub.warehouse.pending.${user.id}`,original=await page.evaluate(k=>localStorage.getItem(k),key);
 // Another office creates the same product, so the real retry is rejected under the DB lock.
 const competing=(await post('/api/warehouse/products',{name,category:'other',unit:'عبوة'})).product;
 const retry=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/warehouse/stock-items' && r.request().method()==='POST');
 await page.getByRole('button',{name:'التأكد من الحركة المعلقة'}).click();expect((await retry).status()).toBe(409);
 await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة الحركة السابقة'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBe(original);
 await page.reload();await page.getByRole('button',{name:'المخازن',exact:true}).click();await page.getByRole('combobox',{name:'المخزن',exact:true}).selectOption(warehouse.id);
 await expect(page.getByRole('button',{name:'التأكد من الحركة المعلقة'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBe(original);
 const renamed=await page.request.patch(`/api/warehouse/products/${competing.id}`,{headers,data:{name:`${name} آخر`}});expect(renamed.status(),await renamed.text()).toBe(200);
 const late=await page.request.post('/api/warehouse/stock-items',{headers,data:first});expect(late.status(),await late.text()).toBe(201);
 await page.getByRole('button',{name:'التأكد من الحركة المعلقة'}).click();
 await expect(page.getByRole('status').filter({hasText:'الصنف اتضاف'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBeNull();
 const stock=await (await page.request.get(`/api/warehouse/stock?warehouseId=${warehouse.id}`,{headers})).json();
 expect(stock.stock.filter((x:{name:string})=>x.name===name)).toHaveLength(1);expect(stock.stock.find((x:{name:string})=>x.name===name).qty).toBe(120);
});
