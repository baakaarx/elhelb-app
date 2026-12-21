import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { E2E_ADMIN, E2E_API } from './fixtures';

test('مهلة تأكيد الموقع تبقي النقطة وتعيد نفس المعرّف بدون تكرار',async({page})=>{
 test.setTimeout(90000);
 const login=await page.request.post(`${E2E_API}/api/auth/login`,{data:E2E_ADMIN});const admin=(await login.json()).token;
 const email=`gps-timeout-${Date.now()}@test.example`,password='RepPassword123!';
 const rep=await page.request.post(`${E2E_API}/api/reps`,{headers:{Authorization:`Bearer ${admin}`},data:{name:'مهندس مهلة الموقع',email,password,region:'الإسكندرية'}});expect(rep.status()).toBe(201);const user=(await rep.json()).user;
 await page.setViewportSize({width:420,height:850});await page.goto(`${E2E_API}/app/`);
 await page.getByPlaceholder('rep@company.com').fill(email);await page.getByPlaceholder('••••••••').fill(password);await page.getByRole('button',{name:'دخول',exact:true}).click();
 await page.waitForFunction(()=>localStorage.getItem('mandoub_token')!==null);
 const token=await page.evaluate(()=>localStorage.getItem('mandoub_token'));
 const started=await page.request.post(`${E2E_API}/api/shifts/start`,{headers:{Authorization:`Bearer ${token}`},data:{consentVersion:'1.0',deviceId:'gps-timeout-test',location:{lat:31.2,lng:29.9,accuracy:8}}});expect(started.status()).toBe(200);const shift=(await started.json()).shift;
 const id=randomUUID(),now=Date.now();
 await page.evaluate(({id,now,shiftId,userId})=>{
  const p={id,shiftId,lat:31.21,lng:29.91,accuracy:8,speed:null,heading:null,battery:null,recordedAt:now};
  localStorage.setItem('mandoub.outbox',JSON.stringify([{key:id,kind:'location',payload:JSON.stringify(p),createdAt:now,attempts:0,rejected:false}]));
  localStorage.setItem('mandoub_outbox_owner',userId);localStorage.setItem('mandoub_active_user',userId);
 },{id,now,shiftId:shift.id,userId:user.id});
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});let first=true,allow=false,duplicate=false;const ids:string[]=[];
 await page.route('**/api/locations',async route=>{
  if(route.request().method()!=='POST')return route.continue();
  const points=route.request().postDataJSON().points;ids.push(...points.map((p:{id:string})=>p.id));
  if(first){first=false;const r=await route.fetch();expect(r.status()).toBe(200);expect((await r.json()).accepted).toBe(1);await gate;await route.fulfill({response:r}).catch(()=>{});return;}
  if(!allow)return route.fulfill({status:503,json:{error:'temporary'}});
  const r=await route.fetch();const body=await r.json();duplicate=body.duplicates===1;return route.fulfill({response:r});
 });
 try{
  await page.reload();await expect.poll(()=>first,{timeout:15000}).toBe(false);
  await page.getByRole('tab',{name:'حسابي'}).click();
  await page.getByRole('button',{name:'مزامنة الآن'}).click();
  await expect(page.getByRole('button',{name:/مزامنة/})).toBeDisabled();
  await expect(page.getByRole('button',{name:'مزامنة الآن'})).toBeEnabled({timeout:45000});
  expect(await page.evaluate(id=>JSON.parse(localStorage.getItem('mandoub.outbox')||'[]').some((x:{key:string})=>x.key===id),id)).toBe(true);
  allow=true;release();await page.getByRole('button',{name:'مزامنة الآن'}).click();
  await expect.poll(()=>page.evaluate(id=>JSON.parse(localStorage.getItem('mandoub.outbox')||'[]').some((x:{key:string})=>x.key===id),id)).toBe(false);
  expect(ids.length).toBeGreaterThanOrEqual(2);expect(ids.every(x=>x===id)).toBe(true);expect(duplicate).toBe(true);
 }finally{release();}
});
