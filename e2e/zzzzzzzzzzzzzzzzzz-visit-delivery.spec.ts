import {test,expect} from '@playwright/test';
import {E2E_ADMIN,E2E_API,E2E_REP_PASSWORD} from './fixtures';

test('بداية الزيارة تحفظ قبل الشبكة وتستعيد الرد المفقود بعد إعادة التشغيل',async({page,context})=>{
 await context.grantPermissions(['geolocation'],{origin:E2E_API});
 await context.setGeolocation({latitude:31.2,longitude:29.9,accuracy:8});
 const adminLogin=await page.request.post(`${E2E_API}/api/auth/login`,{data:E2E_ADMIN});expect(adminLogin.ok()).toBeTruthy();const admin={Authorization:`Bearer ${(await adminLogin.json()).token}`};
 const email=`visit-delivery-${Date.now()}@example.test`;
 const rep=await page.request.post(`${E2E_API}/api/reps`,{headers:admin,data:{name:'مهندس حفظ الزيارة',email,password:E2E_REP_PASSWORD,region:'الإسكندرية'}});expect(rep.status(),await rep.text()).toBe(201);const user=(await rep.json()).user;
 const customer=await page.request.post(`${E2E_API}/api/customers`,{headers:admin,data:{name:'عميل اختبار حفظ الزيارة',repId:user.id}});expect(customer.status(),await customer.text()).toBe(201);const customerId=(await customer.json()).customer.id;
 const login=await page.request.post(`${E2E_API}/api/auth/login`,{data:{email,password:E2E_REP_PASSWORD}});expect(login.ok()).toBeTruthy();const repAuth={Authorization:`Bearer ${(await login.json()).token}`};
 const start=await page.request.post(`${E2E_API}/api/shifts/start`,{headers:repAuth,data:{consentVersion:'1.0',deviceId:'test-visit-device',location:{lat:31.2,lng:29.9,accuracy:8}}});expect(start.ok(),await start.text()).toBeTruthy();
 await page.setViewportSize({width:420,height:850});await page.goto(`${E2E_API}/app/`);
 await page.evaluate(()=>localStorage.setItem('mandoub_device_id','test-visit-device'));
 await page.getByPlaceholder('rep@company.com').fill(email);await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);await page.getByRole('button',{name:'دخول',exact:true}).click();
 await expect(page.getByRole('button',{name:'تسجيل طلبية'})).toBeVisible();
 await page.getByRole('tab',{name:'الزيارات'}).click();await page.getByRole('button',{name:'+ تسجيل زيارة جديدة'}).click();
 await page.getByRole('button',{name:/عميل اختبار حفظ الزيارة/}).click();
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve});let committed=false,allowReplay=false,duplicate=false;let id='';const ids:string[]=[];
 await page.route('**/api/visits/check-in',async route=>{
  const body=route.request().postDataJSON();ids.push(body.id);
  if(!id){
   id=body.id;expect(body.recordedAt).toBeUndefined();
   const stored=await page.evaluate(()=>({owner:localStorage.getItem('mandoub_outbox_owner'),rows:JSON.parse(localStorage.getItem('mandoub.outbox')||'[]')}));
   expect(stored.owner).toBe(user.id);const item=stored.rows.find((x:{key:string})=>x.key===id);expect(item.kind).toBe('visit-checkin');expect(JSON.parse(item.payload)).toMatchObject({...body,recordedAt:expect.any(Number)});
   const response=await route.fetch();expect(response.status(),await response.text()).toBe(201);committed=true;await gate;await route.fulfill({response}).catch(()=>{});return;
  }
  if(!allowReplay)return route.fulfill({status:503,json:{error:'temporary'}});
  const response=await route.fetch();const data=await response.json();duplicate=response.status()===200&&data.duplicate===true;await route.fulfill({response});
 });
 try{
  await page.getByRole('button',{name:'تسجيل الحضور في الزيارة'}).click();
  await expect.poll(()=>committed,{timeout:20000}).toBe(true);
  // Simulate closing the runtime after commit but before its response is delivered.
  await page.reload();release();
  await expect(page.getByRole('button',{name:'تسجيل طلبية'})).toBeVisible();
  await expect.poll(()=>page.evaluate(id=>JSON.parse(localStorage.getItem('mandoub.outbox')||'[]').some((x:{key:string})=>x.key===id),id)).toBe(true);
  allowReplay=true;await page.getByRole('tab',{name:'حسابي'}).click();await page.getByRole('button',{name:'مزامنة الآن'}).click();
  await expect.poll(()=>page.evaluate(id=>JSON.parse(localStorage.getItem('mandoub.outbox')||'[]').some((x:{key:string})=>x.key===id),id)).toBe(false);
  expect(duplicate).toBe(true);expect(ids.every(x=>x===id)).toBe(true);
  const visits=await page.request.get(`${E2E_API}/api/visits`,{headers:repAuth});expect(visits.ok()).toBeTruthy();expect((await visits.json()).visits.filter((v:{id:string})=>v.id===id)).toHaveLength(1);
 }finally{release();}
});
