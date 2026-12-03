import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { E2E_ADMIN } from './fixtures';
import { submitLogin } from './helpers';

test('الرفض المباشر لأول محاولة يظل قابلًا للتصحيح دون ترك طلب معلق',async({page})=>{
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));const headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const user=(await (await page.request.get('/api/auth/me',{headers})).json()).user;
 const post=async(path:string,data:object)=>{const r=await page.request.post(path,{headers,data});expect(r.status(),await r.text()).toBe(201);return r.json();};
 const customer=(await post('/api/customers',{name:`عميل رفض مباشر ${Date.now()}`})).customer;
 await post('/api/sales/opening',{id:randomUUID(),customerId:customer.id,amount:100});
 await page.getByRole('button',{name:'المبيعات',exact:true}).click();
 await page.getByLabel('تصفية أسماء المشترين للدفعة').fill(customer.id);
 // The directory is paged and sorted by name; a new customer is not on page one. An operator
 // has to search, and so does the test — otherwise it waits for an option that never arrives.
 const receiptCustomer = page.getByRole('combobox',{name:'العميل (الدفعة)',exact:true});
 await expect(receiptCustomer.locator(`option[value="${customer.id}"]`)).toHaveCount(1,{timeout:15000});
 await receiptCustomer.selectOption(customer.id);
 await page.getByRole('textbox',{name:'المبلغ (ج.م)',exact:true}).fill('50');
 await page.getByRole('button',{name:'مراجعة الدفعة'}).click();
 await post('/api/sales/receipts',{id:randomUUID(),customerId:customer.id,amount:80});
 await page.getByRole('button',{name:'تأكيد وحفظ'}).click();
 await expect(page.getByRole('alert')).toContainText('الدفعة أكبر من المبلغ المتبقي');
 expect(await page.evaluate(k=>localStorage.getItem(k),`mandoub.sales.pending.${user.id}`)).toBeNull();
 await page.getByRole('button',{name:'رجوع للتعديل'}).click();
 await page.getByRole('textbox',{name:'المبلغ (ج.م)',exact:true}).fill('20');
 await page.getByRole('button',{name:'مراجعة الدفعة'}).click();await page.getByRole('button',{name:'تأكيد وحفظ'}).click();
 await expect(page.getByRole('status').filter({hasText:'الدفعة اتحفظت'})).toBeVisible();
});
