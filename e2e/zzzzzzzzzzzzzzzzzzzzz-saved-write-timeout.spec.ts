import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {submitLogin} from './helpers';
import {E2E_ADMIN} from './fixtures';

test('انتهاء مهلة الدفعة يبقي طلبها المحفوظ حتى تأكيده دون تكرار',async({page})=>{
 test.setTimeout(90000);
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));const headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const user=(await (await page.request.get('/api/auth/me',{headers})).json()).user;
 const customer=(await (await page.request.post('/api/customers',{headers,data:{name:`مهلة دفعة ${randomUUID()}`}})).json()).customer;
 expect((await page.request.post('/api/sales/opening',{headers,data:{id:randomUUID(),customerId:customer.id,amount:100}})).status()).toBe(201);
 await page.getByRole('button',{name:'المبيعات',exact:true}).click();await page.getByLabel('تصفية أسماء المشترين للدفعة').fill(customer.id);
 // The directory is paged and sorted by name, so a brand-new customer is not on the first page.
 // Search by id first — exactly what an operator must do — then the option exists.
 const receiptCustomer = page.getByRole('combobox',{name:'العميل (الدفعة)',exact:true});
 await expect(receiptCustomer.locator(`option[value="${customer.id}"]`)).toHaveCount(1,{timeout:15000});
 await receiptCustomer.selectOption(customer.id);
 await page.getByRole('textbox',{name:'المبلغ (ج.م)',exact:true}).fill('50');await page.getByRole('button',{name:'مراجعة الدفعة'}).click();
 let release!:()=>void,first=true,duplicate=false;const gate=new Promise<void>(r=>release=r),ids:string[]=[];
 await page.route('**/api/sales/receipts',async route=>{
  ids.push(route.request().postDataJSON().id);const r=await route.fetch();
  if(first){first=false;expect(r.status()).toBe(201);await gate;await route.fulfill({response:r}).catch(()=>{});}
  else {duplicate=r.status()===200&&(await r.json()).duplicate===true;await route.fulfill({response:r});}
 });
 try{
  await page.getByRole('button',{name:'تأكيد وحفظ'}).click();
  await expect(page.getByRole('alert').filter({hasText:'انتهت مهلة تأكيد العملية'})).toBeVisible({timeout:45000});
  expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).not.toBeNull();
  release();await page.getByRole('button',{name:'تأكيد العملية'}).click();await expect(page.getByRole('status').filter({hasText:'اتأكدنا من العملية'})).toBeVisible();
  expect(duplicate).toBe(true);expect(ids).toHaveLength(2);expect(ids[1]).toBe(ids[0]);
  const statement=await (await page.request.get(`/api/sales/statement/${customer.id}`,{headers})).json();expect(statement.due).toBe(50);expect(statement.receipts).toHaveLength(1);
 }finally{release();}
});

test('انتهاء مهلة حركة مخزن يحتفظ بها ويؤكد نفس الحركة بعد استعادة الاتصال',async({page})=>{
 test.setTimeout(90000);
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));const headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const user=(await (await page.request.get('/api/auth/me',{headers})).json()).user;
 await page.getByRole('button',{name:'المخازن',exact:true}).click();await page.getByLabel('اسم مخزن جديد').fill(`مخزن مهلة ${randomUUID()}`);await page.getByRole('button',{name:'إضافة مخزن'}).click();
 await page.getByLabel('اسم الصنف').fill(`صنف مهلة ${randomUUID()}`);await page.getByLabel('الوحدة',{exact:true}).fill('كيس');await page.getByLabel('الرصيد الافتتاحي للمخزن المحدد').fill('10');
 let release!:()=>void,first=true,duplicate=false;const gate=new Promise<void>(r=>release=r),ids:string[]=[];
 await page.route('**/api/warehouse/stock-items',async route=>{
  ids.push(route.request().postDataJSON().id);const r=await route.fetch();
  if(first){first=false;expect(r.status()).toBe(201);await gate;await route.fulfill({response:r}).catch(()=>{});}
  else {duplicate=r.status()===200&&(await r.json()).duplicate===true;await route.fulfill({response:r});}
 });
 try{
  await page.getByRole('button',{name:'إضافة صنف'}).click();
  await expect(page.getByText('انتهت مهلة تأكيد العملية', {exact:false})).toBeVisible({timeout:45000});
  expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.warehouse.pending.${user.id}`)).not.toBeNull();
  release();await page.getByRole('button',{name:'التأكد من الحركة المعلقة'}).click();
  await expect(page.getByText('الصنف اتضاف للمخزن والرصيد اتحفظ.')).toBeVisible();expect(duplicate).toBe(true);expect(ids).toHaveLength(2);expect(ids[1]).toBe(ids[0]);
 }finally{release();}
});
