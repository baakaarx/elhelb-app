import { test, expect, type Page } from '@playwright/test';
import { E2E_API, E2E_REPS, E2E_REP_PASSWORD } from './fixtures';

async function login(page:Page,email:string) {
  await page.getByPlaceholder('rep@company.com').fill(email);
  await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);
  await page.getByRole('button',{name:'دخول',exact:true}).click();
  await expect(page.getByRole('button',{name:'تسجيل طلبية'})).toBeVisible();
}
async function logout(page:Page) {
  await page.getByRole('tab',{name:'حسابي'}).click();
  await page.getByText('تسجيل الخروج وإيقاف التتبع').click();
  await expect(page.getByPlaceholder('rep@company.com')).toBeVisible();
}

for (const sameUser of [false,true]) test(`رد انتهاء جلسة قديمة لا يخرج الجلسة الجديدة${sameUser?' لنفس الحساب':''}`,async({page})=>{
  await page.setViewportSize({width:420,height:850});await page.goto(`${E2E_API}/app/`);
  await login(page,E2E_REPS[0].email);
  let release!:()=>void,hit!:()=>void,delivered!:()=>void;
  const gate=new Promise<void>(r=>release=r), started=new Promise<void>(r=>hit=r), done=new Promise<void>(r=>delivered=r);
  let captured=false;
  await page.route('**/api/me/shift?*',async route=>{
    if(!captured){captured=true;hit();await gate;await route.fulfill({status:401,contentType:'application/json',body:JSON.stringify({error:'انتهت الجلسة'})});delivered();}
    else await route.continue();
  });
  await page.getByRole('tab',{name:'الزيارات'}).click();await started;
  await logout(page);await login(page,E2E_REPS[sameUser?0:1].email);
  const currentToken=await page.evaluate(()=>localStorage.getItem('mandoub_token'));
  release();await done;await page.waitForTimeout(400);
  await expect(page.getByPlaceholder('rep@company.com')).toHaveCount(0);
  expect(await page.evaluate(()=>localStorage.getItem('mandoub_token'))).toBe(currentToken);
  await page.getByRole('tab',{name:'الزيارات'}).click();await expect(page.getByRole('tab',{name:'الزيارات'})).toBeVisible();
});

test('رد زيارات الحساب القديم لا يظهر في الحساب الجديد',async({page})=>{
  await page.setViewportSize({width:420,height:850});await page.goto(`${E2E_API}/app/`);await login(page,E2E_REPS[0].email);
  let release!:()=>void,hit!:()=>void,delivered!:()=>void;
  const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>hit=r),done=new Promise<void>(r=>delivered=r);
  let captured=false;
  await page.route('**/api/visits',async route=>{
    if(!captured){captured=true;const response=await route.fetch();const body=await response.json();
      expect(body.visits.some((v:{customerName:string})=>v.customerName==='مزرعة النور')).toBeTruthy();
      hit();await gate;await route.fulfill({response});delivered();
    }else await route.continue();
  });
  await page.getByRole('tab',{name:'الزيارات'}).click();await started;
  await logout(page);await login(page,E2E_REPS[1].email);await page.getByRole('tab',{name:'الزيارات'}).click();
  await expect(page.getByText('مزرعة النور',{exact:true})).toHaveCount(0);
  release();await done;await page.waitForTimeout(400);
  await expect(page.getByText('مزرعة النور',{exact:true})).toHaveCount(0);
  await expect(page.getByPlaceholder('rep@company.com')).toHaveCount(0);
});

test('انتهاء الجلسة الحالية فعلًا ما زال يعيد المهندس لشاشة الدخول',async({page})=>{
  await page.setViewportSize({width:420,height:850});await page.goto(`${E2E_API}/app/`);await login(page,E2E_REPS[0].email);
  await page.route('**/api/me/shift?*',route=>route.fulfill({status:401,contentType:'application/json',body:JSON.stringify({error:'انتهت الجلسة'})}));
  await page.getByRole('tab',{name:'الزيارات'}).click();
  await expect(page.getByPlaceholder('rep@company.com')).toBeVisible();
  expect(await page.evaluate(()=>localStorage.getItem('mandoub_token'))).toBeNull();
});
