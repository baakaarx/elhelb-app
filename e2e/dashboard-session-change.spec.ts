import { test, expect } from '@playwright/test';
import { E2E_ADMIN } from './fixtures';
import { signInAsManager } from './helpers';

test('تغيير حساب المكتب في تبويب آخر يمنع عمل التبويب القديم ويحفظ الجلسة الجديدة', async ({page,context})=>{
 await signInAsManager(page);
 let hit!:()=>void, release!:()=>void, delivered!:()=>void;
 const started=new Promise<void>(r=>hit=r),gate=new Promise<void>(r=>release=r),done=new Promise<void>(r=>delivered=r);
 let intercepted=false;
 await page.route('**/api/overview',async route=>{
  if(intercepted) return route.continue();
  intercepted=true;hit();await gate;
  await route.fulfill({status:401,json:{error:'جلسة قديمة'}});delivered();
 });
 await page.locator('button.refresh-button').click();await started;
 const newer=await page.request.post('/api/auth/login',{data:E2E_ADMIN});expect(newer.ok()).toBeTruthy();
 const token=(await newer.json()).token as string;
 const other=await context.newPage();await other.goto('/privacy');
 await other.evaluate(value=>localStorage.setItem('mandoub.token',value),token);
 await expect(page.getByLabel('كلمة المرور')).toBeVisible();
 release();await done;
 expect(await page.evaluate(()=>localStorage.getItem('mandoub.token'))).toBe(token);
 await other.goto('/');await expect(other.getByRole('button',{name:'خروج'})).toBeVisible();
 expect(await other.evaluate(()=>localStorage.getItem('mandoub.token'))).toBe(token);
 await other.close();
});
