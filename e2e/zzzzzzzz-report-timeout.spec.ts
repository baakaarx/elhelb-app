import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { E2E_ADMIN, E2E_API } from './fixtures';

test('تقرير محفوظ ينتظر المهلة ثم يعاد تأكيده بنفس المعرّف',async({page})=>{
 test.setTimeout(90000);
 const login=await page.request.post(`${E2E_API}/api/auth/login`,{data:E2E_ADMIN});const admin=(await login.json()).token;
 const email=`report-timeout-${Date.now()}@test.example`,password='RepPassword123!';
 const rep=await page.request.post(`${E2E_API}/api/reps`,{headers:{Authorization:`Bearer ${admin}`},data:{name:'مهندس مهلة التقرير',email,password,region:'الإسكندرية'}});expect(rep.status()).toBe(201);const user=(await rep.json()).user;
 await page.setViewportSize({width:420,height:850});await page.goto(`${E2E_API}/app/`);
 await page.getByPlaceholder('rep@company.com').fill(email);await page.getByPlaceholder('••••••••').fill(password);await page.getByRole('button',{name:'دخول',exact:true}).click();
 await expect(page.getByRole('button',{name:'تسجيل طلبية'})).toBeVisible();
 const id=randomUUID(),now=Date.now();
 await page.evaluate(({id,now,userId})=>{
  const report={id,type:'note',title:'تجربة مهلة التقرير',body:'بيانات محفوظة',customer:'',amount:null,location:null};
  localStorage.setItem('mandoub.outbox',JSON.stringify([{key:id,kind:'report',payload:JSON.stringify(report),createdAt:now,attempts:0,rejected:false}]));
  localStorage.setItem('mandoub_outbox_owner',userId);localStorage.setItem('mandoub_active_user',userId);
 },{id,now,userId:user.id});
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});let first=true,allow=false,duplicate=false;const ids:string[]=[];
 await page.route('**/api/reports',async route=>{
  if(route.request().method()!=='POST')return route.continue();
  ids.push(route.request().postDataJSON().id);
  if(first){first=false;const r=await route.fetch();expect(r.status()).toBe(201);await gate;await route.fulfill({response:r}).catch(()=>{});return;}
  if(!allow)return route.fulfill({status:503,json:{error:'temporary'}});
  const r=await route.fetch();const body=await r.json();duplicate=r.status()===200 && body.duplicate===true;return route.fulfill({response:r});
 });
 try{
  await page.reload();await expect.poll(()=>first,{timeout:15000}).toBe(false);
  await page.getByRole('tab',{name:'حسابي'}).click();await page.getByRole('button',{name:'مزامنة الآن'}).click();
  await expect(page.getByRole('button',{name:/مزامنة/})).toBeDisabled();
  await expect(page.getByRole('button',{name:'مزامنة الآن'})).toBeEnabled({timeout:45000});
  expect(await page.evaluate(id=>JSON.parse(localStorage.getItem('mandoub.outbox')||'[]').some((x:{key:string})=>x.key===id),id)).toBe(true);
  allow=true;release();await page.getByRole('button',{name:'مزامنة الآن'}).click();
  await expect.poll(()=>page.evaluate(id=>JSON.parse(localStorage.getItem('mandoub.outbox')||'[]').some((x:{key:string})=>x.key===id),id)).toBe(false);
  expect(ids.length).toBeGreaterThanOrEqual(2);expect(ids.every(x=>x===id)).toBe(true);expect(duplicate).toBe(true);
  const reportList=await page.request.get(`${E2E_API}/api/reports`,{headers:{Authorization:`Bearer ${admin}`}});
  expect((await reportList.json()).reports.filter((r:{id:string})=>r.id===id)).toHaveLength(1);
 }finally{release();}
});
