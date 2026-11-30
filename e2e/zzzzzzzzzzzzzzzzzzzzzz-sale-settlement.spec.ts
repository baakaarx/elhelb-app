import {test,expect,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {selectSalesOption,submitLogin} from './helpers';
import {E2E_ADMIN} from './fixtures';

async function setup(page:Page, seedLarge=false){
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token')),headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const user=(await (await page.request.get('/api/auth/me',{headers})).json()).user;
 const post=async(path:string,data:object)=>{const r=await page.request.post(path,{headers,data});expect(r.status(),await r.text()).toBe(201);return r.json();};
 if(seedLarge){
  const prefix=randomUUID();
  for(let i=0;i<51;i++){
   await post('/api/customers',{name:`000 صفحة عميل ${prefix}-${i}`});
   await post('/api/warehouse/warehouses',{name:`000 صفحة مخزن ${prefix}-${i}`});
  }
 }
 const customer=(await post('/api/customers',{name:`عميل حماية الفاتورة ${randomUUID()}`})).customer;
 const warehouse=(await post('/api/warehouse/warehouses',{name:`مخزن حماية الفاتورة ${randomUUID()}`})).warehouse;
 const product=(await post('/api/warehouse/products',{name:`صنف حماية الفاتورة ${randomUUID()}`,category:'other',unit:'عبوة'})).product;
 await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:product.id,toWarehouseId:warehouse.id,qty:5});
 if(seedLarge){
  const initial=await (await page.request.get('/api/sales/options',{headers})).json();
  expect(initial.customers.some((item:{id:string})=>item.id===customer.id)).toBe(false);
  expect(initial.warehouses.some((item:{id:string})=>item.id===warehouse.id)).toBe(false);
 }
 await page.getByRole('button',{name:'المبيعات',exact:true}).click();await page.getByRole('button',{name:'تسجيل فاتورة',exact:true}).click();
 const form=page.locator('form').filter({has:page.getByRole('heading',{name:'تسجيل فاتورة'})});
 await selectSalesOption(page,'تصفية الأصناف للسطر ١',product.id,'الصنف ١',product.id);await form.getByRole('textbox',{name:'سعر الوحدة (ج.م)'}).fill('10');
 await page.getByLabel('تصفية أسماء المشترين للفاتورة').fill(customer.id);await form.getByRole('combobox',{name:'العميل',exact:true}).selectOption(customer.id);
 await page.getByLabel('تصفية أماكن التخزين').fill(warehouse.id);await form.getByRole('combobox',{name:'المخزن',exact:true}).selectOption(warehouse.id);
 await form.getByRole('combobox',{name:'المهندس المسؤول'}).selectOption('none');await form.getByRole('textbox',{name:'الكمية'}).fill('1');await form.getByRole('textbox',{name:'المدفوع دلوقتي (ج.م)'}).fill('0');await page.getByRole('button',{name:'مراجعة الفاتورة'}).click();
 return {headers,user,customer,warehouse,product};
}

test('تجهيز فاتورة يجد العميل والمخزن خارج الصفحة الأولى',async({page})=>{
 test.setTimeout(90000);
 const {customer,warehouse,product}=await setup(page,true);
 const review=page.getByLabel('مراجعة العملية');
 await expect(review).toContainText(customer.name);await expect(review).toContainText(warehouse.name);await expect(review).toContainText(product.name);
});

test('رفض أول فاتورة من وسيط يمنع الطلب المتأخر ويتيح فاتورة جديدة برقم آخر',async({page})=>{
 const {headers,user,customer,warehouse,product}=await setup(page);let first:any;
 await page.route('**/api/sales',async route=>{if(route.request().method()!=='POST')return route.continue();first=route.request().postDataJSON();await route.fulfill({status:400,body:'proxy error'});});
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();await expect(page.getByRole('alert')).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).toBeNull();
 const late=await page.request.post('/api/sales',{headers,data:first});expect(late.status(),await late.text()).toBe(409);expect((await late.json()).code).toBe('REQUEST_CANCELLED');
 let overview=await (await page.request.get('/api/sales/overview',{headers})).json();expect(overview.latest.some((x:{customerName:string})=>x.customerName===customer.name)).toBe(false);expect(overview.stock.find((x:{warehouseId:string;productId:string})=>x.warehouseId===warehouse.id&&x.productId===product.id).qty).toBe(5);
 await page.unroute('**/api/sales');const next=page.waitForRequest(r=>new URL(r.url()).pathname==='/api/sales'&&r.method()==='POST');await page.getByRole('button',{name:'تأكيد وحفظ'}).click();expect((await next).postDataJSON().id).not.toBe(first.id);
 await expect(page.getByRole('status').filter({hasText:'الفاتورة اتسجلت'})).toBeVisible();overview=await (await page.request.get('/api/sales/overview',{headers})).json();expect(overview.latest.filter((x:{customerName:string})=>x.customerName===customer.name)).toHaveLength(1);expect(overview.stock.find((x:{warehouseId:string;productId:string})=>x.warehouseId===warehouse.id&&x.productId===product.id).qty).toBe(4);
});

test('لو الفاتورة اتحفظت قبل رفض الوسيط تبقى معلقة حتى تأكيد مطابق',async({page})=>{
 const {headers,user,customer,warehouse,product}=await setup(page);let first=true;
 await page.route('**/api/sales',async route=>{if(route.request().method()!=='POST')return route.continue();if(first){first=false;const real=await route.fetch();expect(real.status()).toBe(201);await route.fulfill({status:400,body:'proxy error'});}else await route.continue();});
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
 await page.getByRole('button',{name:'تأكيد العملية'}).click();await expect(page.getByRole('status').filter({hasText:'اتأكدنا من العملية'})).toBeVisible();
 const overview=await (await page.request.get('/api/sales/overview',{headers})).json();expect(overview.latest.filter((x:{customerName:string})=>x.customerName===customer.name)).toHaveLength(1);expect(overview.stock.find((x:{warehouseId:string;productId:string})=>x.warehouseId===warehouse.id&&x.productId===product.id).qty).toBe(4);
});

test('فشل أو رد غير مطابق للحاجز يحفظ الفاتورة المعلقة',async({page})=>{
 const {user}=await setup(page);
 await page.route('**/api/sales',route=>route.fulfill({status:400,body:'proxy error'}));await page.route('**/api/sales/settle-rejection',route=>route.fulfill({status:200,json:{ok:true,state:'cancelled',requestId:randomUUID()}}));
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
});

test('رفض حقيقي لنقص المخزون يحرر الفاتورة بأمان ويطلب تحديث الأرقام',async({page})=>{
 const {headers,user,customer,warehouse,product}=await setup(page);
 const movement=await page.request.post('/api/warehouse/movements',{headers,data:{id:randomUUID(),kind:'out',productId:product.id,fromWarehouseId:warehouse.id,qty:5}});expect(movement.status(),await movement.text()).toBe(201);
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();
 await expect(page.getByRole('alert').filter({hasText:'الفاتورة لم تُحفظ ولم يُخصم أي صنف'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).toBeNull();await expect(page.getByRole('heading',{name:'لازم نحدّث الأرقام الأول'})).toBeVisible();
 const overview=await (await page.request.get('/api/sales/overview',{headers})).json();expect(overview.latest.some((x:{customerName:string})=>x.customerName===customer.name)).toBe(false);expect(overview.stock.find((x:{warehouseId:string;productId:string})=>x.warehouseId===warehouse.id&&x.productId===product.id).qty).toBe(0);
});

test('التبويب الآخر لا يسجل أثناء تسوية حاجز الفاتورة ويطلب التحديث بعده',async({page,context})=>{
 await setup(page);const second=await context.newPage();await second.goto('/');await second.getByRole('button',{name:'المبيعات',exact:true}).click();await expect(second.getByRole('button',{name:'تسجيل فاتورة',exact:true})).toBeVisible();
 let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),waiting=new Promise<void>(r=>started=r);
 await page.route('**/api/sales',route=>route.fulfill({status:400,body:'proxy error'}));
 await page.route('**/api/sales/settle-rejection',async route=>{started();await gate;await route.continue();});
 try{
  await page.getByRole('button',{name:'تأكيد وحفظ'}).click();await waiting;await expect(second.getByRole('heading',{name:'عملية محتاجة تأكيد'})).toBeVisible();
  await expect(second.getByRole('button',{name:'تسجيل فاتورة',exact:true})).toHaveCount(0);release();await expect(second.getByRole('heading',{name:'لازم نحدّث الأرقام الأول'})).toBeVisible();
  await second.getByRole('button',{name:'تحديث الأرقام'}).click();await expect(second.getByRole('button',{name:'تسجيل فاتورة',exact:true})).toBeVisible();
 }finally{release();await second.close();}
});

test('ضياع رد حاجز الفاتورة يتعافى بإعادة تأكيده بعد إعادة التحميل',async({page})=>{
 const {headers,user,customer,warehouse,product}=await setup(page);let first:any,attempt=0;
 await page.route('**/api/sales',async route=>{attempt++;if(attempt===1){first=route.request().postDataJSON();await route.fulfill({status:400,body:'proxy error'});}else await route.continue();});
 await page.route('**/api/sales/settle-rejection',async route=>{await route.fetch();await route.abort('failed');});
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة العملية'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();const late=await page.request.post('/api/sales',{headers,data:first});expect(late.status()).toBe(409);expect((await late.json()).code).toBe('REQUEST_CANCELLED');
 await page.unroute('**/api/sales/settle-rejection');await page.reload();await page.getByRole('button',{name:'المبيعات',exact:true}).click();await page.getByRole('button',{name:'تأكيد العملية'}).click();
 await expect(page.getByRole('alert').filter({hasText:'اتأكدنا إن الفاتورة اتوقفت قبل الحفظ'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).toBeNull();await expect(page.getByRole('heading',{name:'لازم نحدّث الأرقام الأول'})).toBeVisible();
 const overview=await (await page.request.get('/api/sales/overview',{headers})).json();expect(overview.latest.some((x:{customerName:string})=>x.customerName===customer.name)).toBe(false);expect(overview.stock.find((x:{warehouseId:string;productId:string})=>x.warehouseId===warehouse.id&&x.productId===product.id).qty).toBe(5);
});
