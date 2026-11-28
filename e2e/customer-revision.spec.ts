import { test, expect } from '@playwright/test';
import { signInAsManager } from './helpers';

test('تغيير القائمة بين الصفحات يعيد العملاء للبداية مع توضيح السبب', async ({page})=>{
 await signInAsManager(page);
 let template: Record<string, unknown> | undefined;
 let sentRevision: string | null = null;
 await page.route(/\/api\/customers\?.*$/,async route=>{
  const url = new URL(route.request().url());
  if (url.searchParams.get('offset') === '100') {
   sentRevision = url.searchParams.get('revision');
   return route.fulfill({status:409,json:{code:'CUSTOMERS_CHANGED',error:'تغيرت قائمة العملاء'}});
  }
  const response=await route.fetch(); const body=await response.json();
  template=body.customers[0]??template;
  if (!template) throw Error('customer fixture missing');
  await route.fulfill({json:{customers:Array.from({length:100},(_,i)=>({...template,id:`test-${i}`,name:`عميل تجريبي ${i}`})),hasMore:true,revision:'5'}});
 });
 await page.locator('button.nav-item').filter({hasText:'العملاء'}).click();
 await expect(page.getByRole('button',{name:'التالي',exact:true})).toBeEnabled();
 await page.getByRole('button',{name:'التالي',exact:true}).click();
 await expect(page.getByText('تغيرت قائمة العملاء؛ رجعنا للصفحة الأولى لتجنب فقد أو تكرار سجلات.')).toBeVisible();
 await expect(page.getByText('صفحة ١',{exact:true})).toBeVisible();
 expect(sentRevision).toBe('5');
});
