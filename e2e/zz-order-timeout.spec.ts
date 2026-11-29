import { test, expect } from '@playwright/test';
import { E2E_ADMIN, E2E_API, E2E_REPS, E2E_REP_PASSWORD } from './fixtures';
import { submitLogin } from './helpers';

test('الطلبية لا تتكرر إذا حفظها السيرفر وتأخر التأكيد عن المهلة', async ({ page }) => {
  test.setTimeout(90000);
  const manager = await page.context().newPage();
  await manager.goto('/');
  await submitLogin(manager, E2E_ADMIN.email, E2E_ADMIN.password);
  const tab = manager.locator('button.nav-item').filter({hasText:'الزيارات والطلبيات'});
  await tab.click(); await manager.getByRole('tab',{name:/الطلبيات/}).click();
  await page.setViewportSize({width:420,height:850}); await page.goto(`${E2E_API}/app/`);
  await page.getByPlaceholder('rep@company.com').fill(E2E_REPS[0].email);
  await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);
  await page.getByRole('button',{name:'دخول',exact:true}).click();
  await page.getByRole('button',{name:'تسجيل طلبية'}).click();
  await page.getByRole('button',{name:/مزرعة النور/}).click();
  await page.getByPlaceholder('مثال: ٢٠ مبيد حشري فرتاك').fill('٤ يوريا');
  const note=`مهلة تأكيد ${Date.now()}`;
  await page.getByPlaceholder('مثال: التسليم السبت الصبح').fill(note);
  let release!:()=>void; const gate = new Promise<void>(resolve=>{release=resolve;});
  let firstId='', firstStored=false, allowReplay=false; const ids:string[]=[];
  await page.route('**/api/orders',async route=>{
    if(route.request().method()!=='POST')return route.continue();
    const order=route.request().postDataJSON();ids.push(order.id);
    if(!firstId){
      firstId=order.id;
      firstStored=await page.evaluate(id=>JSON.parse(localStorage.getItem('mandoub.outbox')||'[]').some((x:{key:string})=>x.key===id),firstId);
      const saved=await route.fetch(); expect(saved.status()).toBe(201);
      await gate; await route.fulfill({response:saved}).catch(()=>{});return;
    }
    if(!allowReplay) return route.fulfill({status:503,json:{error:'temporarily unavailable'}});
    return route.continue();
  });
  await page.getByRole('button',{name:/ابعت الطلبية للمكتب/}).click();
  try {
    await expect(page.getByText(/الطلبية محفوظة على الهاتف، ولم نتأكد من وصولها للمكتب بعد/)).toBeVisible({timeout:45000});
    expect(firstStored).toBe(true);
    expect(await page.evaluate(id=>JSON.parse(localStorage.getItem('mandoub.outbox')||'[]').some((x:{key:string})=>x.key===id),firstId)).toBe(true);
    await expect(manager.locator('.order-card').filter({hasText:note})).toHaveCount(1);
    release(); allowReplay=true;
    await page.getByRole('tab',{name:'حسابي'}).click();
    await page.getByRole('button',{name:/مزامنة الآن/}).click();
    await expect.poll(()=>page.evaluate(id=>JSON.parse(localStorage.getItem('mandoub.outbox')||'[]').some((x:{key:string})=>x.key===id),firstId)).toBe(false);
    expect(ids.length).toBeGreaterThanOrEqual(2); expect(ids.every(id=>id===firstId)).toBe(true);
    await expect(manager.locator('.order-card').filter({hasText:note})).toHaveCount(1);
  } finally {release();await manager.close();}
});
