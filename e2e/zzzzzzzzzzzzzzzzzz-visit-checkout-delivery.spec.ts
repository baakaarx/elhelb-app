import {test,expect} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {E2E_ADMIN,E2E_API,E2E_REP_PASSWORD} from './fixtures';

test('نتيجة الزيارة تحفظ قبل الإرسال وتتعافى عند فقد الرد وإعادة التشغيل',async({page,context})=>{
 await context.grantPermissions(['geolocation'],{origin:E2E_API});await context.setGeolocation({latitude:31.2,longitude:29.9,accuracy:8});
 const adminLogin=await page.request.post(`${E2E_API}/api/auth/login`,{data:E2E_ADMIN});expect(adminLogin.ok()).toBeTruthy();const admin={Authorization:`Bearer ${(await adminLogin.json()).token}`};
 const email=`checkout-delivery-${randomUUID()}@example.test`;
 const rep=await page.request.post(`${E2E_API}/api/reps`,{headers:admin,data:{name:'مهندس حفظ النتيجة',email,password:E2E_REP_PASSWORD,region:'الإسكندرية'}});expect(rep.status(),await rep.text()).toBe(201);const user=(await rep.json()).user;
 const created=await page.request.post(`${E2E_API}/api/customers`,{headers:admin,data:{name:'عميل حفظ نتيجة الزيارة',repId:user.id}});expect(created.status(),await created.text()).toBe(201);const customer=(await created.json()).customer;
 const login=await page.request.post(`${E2E_API}/api/auth/login`,{data:{email,password:E2E_REP_PASSWORD}});expect(login.ok()).toBeTruthy();const repAuth={Authorization:`Bearer ${(await login.json()).token}`};
 const start=await page.request.post(`${E2E_API}/api/shifts/start`,{headers:repAuth,data:{consentVersion:'1.0',deviceId:'test-checkout-device',location:{lat:31.2,lng:29.9,accuracy:8}}});expect(start.ok(),await start.text()).toBeTruthy();
 const visitId=randomUUID();const visit=await page.request.post(`${E2E_API}/api/visits/check-in`,{headers:repAuth,data:{id:visitId,customerId:customer.id,purpose:'visit',location:{lat:31.2,lng:29.9,accuracy:8}}});expect(visit.ok(),await visit.text()).toBeTruthy();
 await page.setViewportSize({width:420,height:850});await page.goto(`${E2E_API}/app/`);await page.evaluate(()=>localStorage.setItem('mandoub_device_id','test-checkout-device'));
 await page.getByPlaceholder('rep@company.com').fill(email);await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);await page.getByRole('button',{name:'دخول',exact:true}).click();
 await page.getByRole('button',{name:'إنهاء الزيارة',exact:true}).click();await page.getByPlaceholder('اتفقنا على توريد ٢٠ كرتونة الأسبوع القادم').fill('تم الاتفاق مع العميل');
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve});let committed=false,allowReplay=false,duplicate=false;const bodies:any[]=[];let savedBeforeSend=false;
 await page.route(`**/api/visits/${visitId}/check-out`,async route=>{
  const body=route.request().postDataJSON();bodies.push(body);
  if(bodies.length===1){
   /*
    * Read the queue from IndexedDB, not from `localStorage`.
    *
    * The block below fills `Storage.prototype.setItem` for `mandoub.outbox` before the outcome is
    * submitted, precisely to prove the save does not depend on it. Reading the compatibility key
    * here asked «did the save work?» of the one store this test had just made unwritable.
    */
   const stored=await page.evaluate(async()=>{
    const database=await new Promise<IDBDatabase>((resolve,reject)=>{const r=indexedDB.open('mandoub-outbox');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
    const rows=await new Promise<string>(resolve=>{const r=database.transaction('outbox','readonly').objectStore('outbox').get('queue');r.onsuccess=()=>resolve((r.result as {items?:string}|undefined)?.items??'[]');});
    database.close();
    return {owner:localStorage.getItem('mandoub_outbox_owner'),rows:JSON.parse(rows) as Array<{key:string;kind:string;payload:string}>};
   });
   const item=stored.rows.find((x:{key:string})=>x.key===`checkout:${visitId}`);
   savedBeforeSend=stored.owner===user.id&&item?.kind==='visit-checkout'&&JSON.parse(item.payload).body.requestId===body.requestId;
   const response=await route.fetch();expect(response.ok(),await response.text()).toBeTruthy();committed=true;await gate;await route.fulfill({response}).catch(()=>{});return;
  }
  if(!allowReplay)return route.fulfill({status:503,json:{error:'temporary'}});
  const response=await route.fetch();const data=await response.json();duplicate=response.status()===200&&data.duplicate===true;await route.fulfill({response});
 });
 try{
  /*
   * A full `localStorage` no longer stops the save, and this is the one place that changed.
   *
   * This block used to fill `Storage.prototype.setItem` and assert that the sheet stayed open with
   * the typed result intact — correct when `localStorage` *was* the queue: a full store meant the
   * visit was not saved anywhere, and closing the sheet would have lost the outcome. The queue now
   * lives in IndexedDB, so a full `localStorage` means the visit **is** saved and sent, and only the
   * compatibility copy for other tools is missing. Blocking here would report a failure that did not
   * happen and make the engineer retype an outcome the server already received.
   *
   * What still has to hold, and is checked below: exactly one outcome is committed, nothing is
   * duplicated by the missing copy, and the queue survives the reload. The interesting assertion —
   * that nothing is sent when the *row* cannot be stored — needs the row's own store to be full, and
   * that is covered in `server/test/queue-web.test.ts` where the failure can be injected on `put`.
   */
  await page.evaluate(()=>{const original=Storage.prototype.setItem;(window as any).__restoreOutbox=()=>{Storage.prototype.setItem=original;};Storage.prototype.setItem=function(key,value){if(key==='mandoub.outbox')throw new Error('quota');return original.call(this,key,value);};});
  await page.getByRole('button',{name:'إنهاء الزيارة وإرسال النتيجة'}).click();
  await expect.poll(()=>committed,{timeout:20000}).toBe(true);
  await page.evaluate(()=>(window as any).__restoreOutbox());
  expect(savedBeforeSend).toBe(true);
  await page.reload();release();await expect(page.getByRole('button',{name:'تسجيل طلبية'})).toBeVisible();
  await expect.poll(()=>page.evaluate(id=>JSON.parse(localStorage.getItem('mandoub.outbox')||'[]').some((x:{key:string})=>x.key===`checkout:${id}`),visitId)).toBe(true);
  allowReplay=true;await page.getByRole('tab',{name:'حسابي'}).click();await page.getByRole('button',{name:'مزامنة الآن'}).click();
  await expect.poll(()=>page.evaluate(id=>JSON.parse(localStorage.getItem('mandoub.outbox')||'[]').some((x:{key:string})=>x.key===`checkout:${id}`),visitId)).toBe(false);
  expect(duplicate).toBe(true);expect(bodies.length).toBeGreaterThanOrEqual(2);expect(bodies.every(x=>x.requestId===bodies[0].requestId&&x.requestCapturedAt===bodies[0].requestCapturedAt)).toBe(true);
  const visits=await page.request.get(`${E2E_API}/api/visits`,{headers:repAuth});expect(visits.ok()).toBeTruthy();const matches=(await visits.json()).visits.filter((v:{id:string})=>v.id===visitId);expect(matches).toHaveLength(1);expect(matches[0].outcome).toBe('تم الاتفاق مع العميل');
 }finally{release();}
});
