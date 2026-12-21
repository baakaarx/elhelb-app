import { test, expect } from '@playwright/test';
import { E2E_ADMIN } from './fixtures';
import { submitLogin } from './helpers';

test('البحث والطي في الزيارات والفريق دون تغيير البيانات',async({page})=>{
 await page.goto('/');await submitLogin(page,E2E_ADMIN.email,E2E_ADMIN.password);await expect(page.getByRole('button',{name:'خروج'})).toBeVisible();
 const token=await page.evaluate(()=>localStorage.getItem('mandoub.token'));
 const admin={'X-Mandoub-Token':token!,'X-Mandoub-Client':'admin'};
 const post=async(path:string,data:object,headers:Record<string,string>=admin)=>{const r=await page.request.post(path,{headers,data});expect(r.ok(),await r.text()).toBeTruthy();return r.json();};
 const suffix=Date.now(),email=`search-rep-${suffix}@example.test`,password='RepPassword123!';
 const rep=(await post('/api/reps',{name:`أحمد بحث ${suffix}`,email,password,region:'القاهرة'})).user;
 await page.locator('button.nav-item').filter({hasText:'الزيارات والتقارير'}).click();
 const visitSearch=page.getByRole('searchbox',{name:'بحث في الزيارات'});await expect(visitSearch).toBeVisible();await visitSearch.fill('مزرعة النور');
 const card=page.locator('.report').filter({hasText:'مزرعة النور'}).first();await expect(card).toBeVisible();
 await page.getByRole('button',{name:'طي القائمة'}).click();await expect(card).not.toBeVisible();await page.getByRole('button',{name:'فتح القائمة'}).click();await expect(card).toBeVisible();
 await page.getByRole('button',{name:'فريق الميدان',exact:true}).click();const team=page.getByRole('searchbox',{name:'بحث في باقي الفريق'});await team.fill(`احمد بحث ${suffix}`);await expect(page.locator('.team-row').filter({hasText:rep.name})).toBeVisible();
});
