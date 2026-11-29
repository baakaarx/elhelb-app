import { test, expect } from '@playwright/test';
import { submitLogin } from './helpers';
import { E2E_ADMIN } from './fixtures';

test('حركة مخزن غير مقروءة حتى لو نصها فاضي تمنع الكتابة وتحافظ على السجل',async({page,context})=>{
 // Earlier session tests can revoke the shared setup token.
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);
 await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));
 const headers={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const user=(await (await page.request.get('/api/auth/me',{headers})).json()).user;
 const response=await page.request.post('/api/warehouse/warehouses',{headers,data:{name:`مخزن بيانات معلقة ${Date.now()}`}});expect(response.status()).toBe(201);
 const warehouse=(await response.json()).warehouse;
 await page.getByRole('button',{name:'المخازن',exact:true}).click();
 await page.getByRole('combobox',{name:'المخزن',exact:true}).selectOption(warehouse.id);
 await expect(page.getByRole('button',{name:'إضافة صنف'})).toBeEnabled();
 const key=`mandoub.warehouse.pending.${user.id}`;
 const second=await context.newPage();await second.goto('/privacy');await second.evaluate(k=>localStorage.setItem(k,''),key);
 await expect(page.getByRole('alert').filter({hasText:'تعذر قراءة الحركة المحفوظة'})).toBeVisible();
 await expect(page.getByRole('button',{name:'إضافة صنف'})).toBeDisabled();
 await expect(page.getByRole('button',{name:'حفظ الحركة'})).toBeDisabled();
 await page.reload();await page.getByRole('button',{name:'المخازن',exact:true}).click();
 await expect(page.getByRole('alert').filter({hasText:'تعذر قراءة الحركة المحفوظة'})).toBeVisible();
 await expect(page.getByRole('button',{name:'إضافة صنف'})).toBeDisabled();
 expect(await page.evaluate(k=>localStorage.getItem(k),key)).toBe('');
 await page.getByRole('combobox',{name:'المخزن',exact:true}).selectOption(warehouse.id);
 // Removal represents an explicit intervention after investigation, not automatic recovery.
 await second.evaluate(k=>localStorage.removeItem(k),key);
 await expect(page.getByText('لازم تعيد تحميل الأرصدة وتتأكد منها قبل تسجيل حركة جديدة.')).toBeVisible();
 await expect(page.getByRole('button',{name:'إضافة صنف'})).toBeDisabled();
 await page.getByRole('button',{name:'إعادة تحميل الأرصدة'}).click();
 await expect(page.getByRole('button',{name:'إضافة صنف'})).toBeEnabled();
 await second.close();
});
