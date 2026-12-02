import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { submitLogin } from './helpers';
import { E2E_ADMIN, E2E_API, E2E_REPS, E2E_REP_PASSWORD } from './fixtures';

test('بحث المديونيات والطيّ وبحث الفاتورة والمرتجع لا يغيّر الحسابات', async ({page}) => {
  await page.goto('/'); await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);
  await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
  const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));
  const headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
  const post=async(path:string,data:object)=>{const r=await page.request.post(path,{headers,data});expect(r.ok(),await r.text()).toBeTruthy();return r.json();};
  const suffix=Date.now();
  const w=(await post('/api/warehouse/warehouses',{name:`مخزن البحث ${suffix}`})).warehouse;
  const p=(await post('/api/warehouse/products',{name:`صنف البحث ${suffix}`,category:'other',unit:'عبوة'})).product;
  await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:p.id,toWarehouseId:w.id,qty:100});
  const clients:Array<{id:string;name:string}>=[];let sale='';
  for(let i=0;i<12;i++){
    const c=(await post('/api/customers',{name:`عميل بحث ${suffix}-${i}`,phone:'01012345678'})).customer;clients.push(c);
    const id=randomUUID();if(i===11)sale=id;
    await post('/api/sales',{id,customerId:c.id,warehouseId:w.id,paid:0,lines:[{productId:p.id,qty:2,price:10}]});
  }
  const d=await (await page.request.get(`/api/sales/corrections/sale/${sale}`,{headers})).json();
  await page.getByRole('button',{name:'المبيعات',exact:true}).click();
  const panel=page.locator('.panel').filter({has:page.getByRole('heading',{name:'الباقي على العملاء',exact:true})});
  const input=panel.getByRole('searchbox',{name:'بحث في الباقي على العملاء'});
  await expect(input).toBeVisible();
  expect(await panel.locator('tbody tr').count()).toBeLessThanOrEqual(10);
  const total=await page.locator('.stats .stat').last().innerText();
  await input.fill(clients[11].name);await expect(panel.locator('tbody tr')).toHaveCount(1);await expect(panel.locator('tbody tr')).toContainText(clients[11].name);
  await panel.getByRole('button',{name:'طي القائمة'}).click();await expect(panel.locator('tbody tr')).not.toBeVisible();
  await panel.getByRole('button',{name:'فتح القائمة'}).click();await expect(panel.locator('tbody tr')).toBeVisible();
  await panel.getByRole('button',{name:'تسجيل دفعة'}).click();
  // The form now holds a second select (how the money arrived), so name which one.
  await expect(page.locator('#sales-receipt select').first()).toHaveValue(clients[11].id);
  expect(await page.locator('.stats .stat').last().innerText()).toBe(total);
  await input.fill('غير موجود إطلاقا');await expect(panel.getByText('لا توجد نتائج مطابقة للبحث.')).toBeVisible();
  await input.fill('');await expect(panel.getByRole('button',{name:/عرض كل النتائج/})).toBeVisible();
  await panel.getByRole('button',{name:/عرض كل النتائج/}).click();expect(await panel.locator('tbody tr').count()).toBeGreaterThan(10);
  const invoices=page.locator('details.invoice-search');await invoices.locator('summary').click();
  const arabicNumber=String(d.record.invoiceNumber).replace(/\d/g,x=>'٠١٢٣٤٥٦٧٨٩'[Number(x)]);
  await invoices.getByRole('searchbox',{name:'بحث في كل الفواتير'}).fill(arabicNumber);await invoices.getByRole('button',{name:'بحث',exact:true}).click();
  const row=invoices.locator('tbody tr').filter({hasText:clients[11].name});await expect(row).toBeVisible();
  await row.getByRole('button',{name:'تسجيل مرتجع'}).click();
  await expect(page.getByRole('heading',{name:'تسجيل مرتجع'})).toBeVisible();
  await page.getByRole('textbox',{name:`الكمية السليمة المرتجعة - ${p.name} · عبوة`}).fill('1');
  await page.getByRole('textbox',{name:'سبب التصحيح'}).fill('اختبار المرتجع بالبحث');
  await page.getByRole('button',{name:'مراجعة المرتجع'}).click();await page.getByRole('button',{name:'تأكيد المرتجع'}).click();
  await expect(page.getByRole('status').filter({hasText:'المرتجع اتحفظ'})).toBeVisible();
  const after=await (await page.request.get(`/api/sales/corrections/sale/${sale}`,{headers})).json();expect(after.lines[0].returned).toBe(1000);expect(after.balancePiasters).toBe(1000);
});

test('قائمة المهندس تطوي وتبحث في كامل العملاء المحمّلين', async ({page})=>{
  await page.setViewportSize({width:390,height:820});await page.goto(`${E2E_API}/app/`);
  await page.getByPlaceholder('rep@company.com').fill(E2E_REPS[0].email);await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);await page.getByRole('button',{name:'دخول',exact:true}).click();
  await page.route('**/api/customers?*',async route=>{
    const customers=Array.from({length:15},(_,i)=>({id:`id-${i}`,name:`عميل ${i}`,phone:`010000000${String(i).padStart(2,'0')}`,governorate:'',district:'',village:'',notes:'',stage:'new',active:true,visitCount:0,lastVisitAt:null,openVisits:0,repName:''}));
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({customers,hasMore:false})});
  });
  await page.getByRole('tab',{name:'عملائي'}).click();await expect(page.getByText('عميل 9',{exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'عرض كل النتائج'}).click();await expect(page.getByText('عميل 9',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'طي القائمة'}).click();await expect(page.getByText('عميل 9',{exact:true})).toHaveCount(0);
  await page.getByPlaceholder('ابحث عن عميل').fill('عميل ٩');await expect(page.getByText('عميل 9',{exact:true})).toBeVisible();
  await expect(page.getByText('عميل 0',{exact:true})).toHaveCount(0);
});
