import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import {selectSalesOption,submitLogin} from './helpers';
import { E2E_ADMIN } from './fixtures';

test('وصول طلبية لا يلغي حساب العميل وهو في طريقه من السيرفر',async({page})=>{
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);
 await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 await expect(page.getByText('متصل بالبث الحي').first()).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));
 const headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const post=async(path:string,data:object,auth=headers)=>{const r=await page.request.post(path,{headers:auth,data});expect(r.ok(),await r.text()).toBeTruthy();return r.json();};
 const suffix=randomUUID(),email=`statement-race-${suffix}@test.example`,password='RepPassword123!';
 const rep=(await post('/api/reps',{name:'مهندس سباق الحساب',email,password,region:'القاهرة'})).user;
 const customer=(await post('/api/customers',{name:`عميل سباق الحساب ${suffix}`,repId:rep.id})).customer;
 const session=await post('/api/auth/login',{email,password},{} as typeof headers);
 await page.getByRole('button',{name:'المبيعات',exact:true}).click();
 await selectSalesOption(page,'بحث عن عميل لمراجعة الحساب',customer.id,'العميل لمراجعة الحساب',customer.id);
 let release!:()=>void,started!:()=>void;
 const gate=new Promise<void>(r=>release=r),waiting=new Promise<void>(r=>started=r);
 await page.route('**/api/sales/statement/**',async route=>{const response=await route.fetch();started();await gate;await route.fulfill({response});});
 try {
  await page.getByRole('button',{name:'عرض الحساب'}).click();await waiting;
  const refreshed=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/overview');
  const orderId=randomUUID();
  await post('/api/orders',{id:orderId,customerId:customer.id,recommendation:'طلب جديد'}, {'X-Mandoub-Token':session.token,'X-Mandoub-Client':'rep'});
  await expect(page.locator('.order-notice')).toContainText(customer.name);
  await refreshed;
  await expect(page.getByRole('button',{name:'عرض الحساب'})).toBeDisabled();
  await expect(page.getByText('حالة الطلبيات اتغيرت؛ هتتحدّث القائمة بعد إغلاق الشاشة المفتوحة.')).toBeVisible();
  release();
  await expect(page.getByLabel('حساب العميل')).toContainText(customer.name);
  const optionsReload=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sales/options');
  await page.getByRole('combobox',{name:'العميل لمراجعة الحساب'}).selectOption('');
  await optionsReload;
  await page.getByRole('button',{name:'تسجيل فاتورة',exact:true}).click();
  await page.getByRole('combobox',{name:'نوع الفاتورة'}).selectOption('order');
  await expect(page.getByRole('combobox',{name:'الطلبية'}).locator(`option[value="${orderId}"]`)).toHaveCount(1);
 } finally {release();}
});
