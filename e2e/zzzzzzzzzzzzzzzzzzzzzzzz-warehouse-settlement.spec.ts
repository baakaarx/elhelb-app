import {test,expect,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {submitLogin} from './helpers';
import {E2E_ADMIN} from './fixtures';

async function setup(page:Page,type:'movement'|'item'){
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token')),headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const user=(await (await page.request.get('/api/auth/me',{headers})).json()).user;
 const post=async(path:string,data:object)=>{const r=await page.request.post(path,{headers,data});expect(r.status(),await r.text()).toBe(201);return r.json();};
 const warehouse=(await post('/api/warehouse/warehouses',{name:`مخزن الحاجز ${randomUUID()}`})).warehouse;
 const product=(await post('/api/warehouse/products',{name:`صنف الحاجز ${randomUUID()}`,category:'other',unit:'عبوة'})).product;
 await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:product.id,toWarehouseId:warehouse.id,qty:10});
 await page.getByRole('button',{name:'المخازن',exact:true}).click();await page.getByRole('combobox',{name:'المخزن',exact:true}).selectOption(warehouse.id);
 if(type==='movement'){
  await page.getByRole('combobox',{name:'نوع الحركة'}).selectOption('in');await page.getByRole('combobox',{name:'الصنف',exact:true}).selectOption(product.id);await page.getByRole('textbox',{name:'الكمية',exact:true}).fill('2');
 }else{
  await page.getByLabel('اسم الصنف').fill(`صنف جديد ${randomUUID()}`);await page.getByLabel('الوحدة',{exact:true}).fill('عبوة');await page.getByLabel('الرصيد الافتتاحي للمخزن المحدد').fill('2');
 }
 return {headers,user,warehouse,product,path:type==='movement'?'/api/warehouse/movements':'/api/warehouse/stock-items',button:type==='movement'?'حفظ الحركة':'إضافة صنف'};
}
const stock=async(page:Page,headers:Record<string,string>,id:string)=>(await (await page.request.get(`/api/warehouse/stock?warehouseId=${id}`,{headers})).json()).stock;

for(const type of ['movement','item'] as const)test(`رفض أول ${type} يحجز الطلب المتأخر ويتيح رقمًا جديدًا`,async({page})=>{
 const {headers,user,warehouse,product,path,button}=await setup(page,type);let first:any;
 await page.route(`**${path}`,async route=>{first=route.request().postDataJSON();await route.fulfill({status:400,body:'proxy error'});});
 let release!:()=>void,started!:()=>void;const gate=new Promise<void>(resolve=>release=resolve),waiting=new Promise<void>(resolve=>started=resolve);
 await page.route('**/api/warehouse/settle-rejection',async route=>{const response=await route.fetch();started();await gate;await route.fulfill({response}).catch(()=>{});});
 try{
  await page.getByRole('button',{name:button,exact:true}).click();await waiting;
  await expect(page.getByRole('alert').filter({hasText:'في حركة مخزون لم نتأكد من نتيجتها'})).toBeVisible();
  expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.warehouse.pending.${user.id}`)).not.toBeNull();
 }finally{release();}
 await expect(page.getByRole('alert').filter({hasText:'فشل الطلب (400)'})).toBeVisible();
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.warehouse.pending.${user.id}`)).toBeNull();
 const late=await page.request.post(path,{headers,data:first});expect(late.status(),await late.text()).toBe(409);expect((await late.json()).code).toBe('REQUEST_CANCELLED');
 let rows=await stock(page,headers,warehouse.id);expect(rows.find((p:{id:string})=>p.id===product.id).qty).toBe(10);if(type==='item')expect(rows.some((p:{name:string})=>p.name===first.product.name)).toBe(false);
 await page.unroute(`**${path}`);const next=page.waitForRequest(r=>new URL(r.url()).pathname===path&&r.method()==='POST');await page.getByRole('button',{name:button,exact:true}).click();expect((await next).postDataJSON().id).not.toBe(first.id);
 await expect(page.getByRole('status').filter({hasText:type==='movement'?'الحركة اتحفظت':'الصنف اتضاف'})).toBeVisible();rows=await stock(page,headers,warehouse.id);if(type==='movement')expect(rows.find((p:{id:string})=>p.id===product.id).qty).toBe(12);else expect(rows.find((p:{name:string})=>p.name===first.product.name).qty).toBe(2);
});

test('صنف وصل قبل رفض الوسيط يبقى معلقا حتى إعادة تأكيد مطابقة',async({page})=>{
 const {user,path,button}=await setup(page,'item');let first=true;
 await page.route(`**${path}`,async route=>{if(first){first=false;const saved=await route.fetch();expect(saved.status()).toBe(201);await route.fulfill({status:400,body:'proxy error'});}else await route.continue();});
 await page.getByRole('button',{name:button,exact:true}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة الحركة.'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.warehouse.pending.${user.id}`)).not.toBeNull();
 await page.getByRole('button',{name:'التأكد من الحركة المعلقة'}).click();await expect(page.getByRole('status').filter({hasText:'الصنف اتضاف'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.warehouse.pending.${user.id}`)).toBeNull();
});

test('رد حاجز غير مطابق يبقي الحركة معلقة',async({page})=>{
 const {user,path,button}=await setup(page,'movement');await page.route(`**${path}`,route=>route.fulfill({status:400,body:'proxy error'}));await page.route('**/api/warehouse/settle-rejection',route=>route.fulfill({status:200,json:{ok:true,state:'cancelled',requestId:randomUUID()}}));
 await page.getByRole('button',{name:button,exact:true}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة الحركة.'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.warehouse.pending.${user.id}`)).not.toBeNull();
});

test('ضياع رد حاجز المخزن يتعافى بعد إعادة التحميل',async({page})=>{
 const {headers,user,warehouse,product,path,button}=await setup(page,'movement');let first:any,attempt=0;
 await page.route(`**${path}`,async route=>{attempt++;if(attempt===1){first=route.request().postDataJSON();await route.fulfill({status:400,body:'proxy error'});}else await route.continue();});
 await page.route('**/api/warehouse/settle-rejection',async route=>{await route.fetch();await route.abort('failed');});
 await page.getByRole('button',{name:button,exact:true}).click();await expect(page.getByRole('alert').filter({hasText:'لم نتأكد من نتيجة الحركة.'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.warehouse.pending.${user.id}`)).not.toBeNull();
 const late=await page.request.post(path,{headers,data:first});expect(late.status()).toBe(409);expect((await late.json()).code).toBe('REQUEST_CANCELLED');
 await page.unroute('**/api/warehouse/settle-rejection');await page.reload();await page.getByRole('button',{name:'المخازن',exact:true}).click();await page.getByRole('combobox',{name:'المخزن',exact:true}).selectOption(warehouse.id);await page.getByRole('button',{name:'التأكد من الحركة المعلقة'}).click();
 await expect(page.getByRole('alert').filter({hasText:'اتأكدنا إن الحركة اتوقفت قبل الحفظ'})).toBeVisible();expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.warehouse.pending.${user.id}`)).toBeNull();await expect(page.getByRole('button',{name:'إعادة تحميل الأرصدة'})).toBeVisible();expect((await stock(page,headers,warehouse.id)).find((p:{id:string})=>p.id===product.id).qty).toBe(10);
});
