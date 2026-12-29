import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { replayLocationOutbox } from '../../mobile/src/locationQueue.js';
import { replayOutboxActions } from '../../mobile/src/outboxReplay.js';
import { confirmedCheckIn, confirmedCheckOut, confirmedDailyReport, confirmedReport } from '../../mobile/src/actionConfirmation.js';
import type { CheckOutBody } from '../../mobile/src/api.js';
import type { DailyReportInput, GeoPoint, ReportInput, VisitInput } from '../../mobile/src/types.js';
import { IDBFactory } from 'fake-indexeddb';

/*
 * A whole stretch of field work with no signal — every kind of work at once.
 *
 * The route simulation proves a cut in the walk never loses a fix; this one proves the same
 * promise holds for everything else the phone can be asked to remember: a visit opened and
 * closed, a field note, the signed «يومعمل» daily report, and the fixes between them. All of it
 * queues while the towers are down, none of it is confirmed by a failing send, and one flush
 * after the signal returns delivers the lot — through the real replay engine, the real phone
 * queue, and the real server routes, with the office's own confirmation checks on every reply.
 *
 * One thing deliberately leaves the phone without being sent: an «order» row written by an older
 * build. Sales were removed from this product, so the replay drops that legacy kind outright —
 * holding it only nagged forever. A kind this build does not know at all is still held, not sent.
 */
const storage=new Map<string,string>();
(globalThis as unknown as {localStorage:Storage}).localStorage={getItem:k=>storage.get(k)??null,setItem:(k,v)=>{storage.set(k,v);},removeItem:k=>{storage.delete(k);},clear:()=>storage.clear(),key:()=>null,length:0} as Storage;
// Model the origin-wide FIFO Web Lock shared by all queue instances.
let lockTail: Promise<unknown> = Promise.resolve();
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: (_name: string, _options: unknown, callback: () => unknown) => {
  const next = lockTail.then(callback); lockTail = next.catch(() => {}); return next;
} } } });
const {resetForTests}=await import('../../mobile/src/outboxStore.js');
const {createQueue}=await import('../../mobile/src/queue.web.js');
(globalThis as unknown as {indexedDB:IDBFactory}).indexedDB=new IDBFactory();
resetForTests();

const instance=createApp({dbPath:':memory:',production:false,adminEmail:'offline-all@test.local',adminPassword:'AdminPassword123!',retentionDays:365,loginRateLimit:{windowMs:60000,limit:5000}});
const client=request(instance.app);test.after(async()=>instance.close());
const admin=(await client.post('/api/auth/login').send({email:'offline-all@test.local',password:'AdminPassword123!'})).body.token;
await client.post('/api/reps').set('Authorization',`Bearer ${admin}`).send({name:'مهندس المحاكاة الشاملة',email:'offline-all-rep@test.local',password:'RepPassword123!',region:'الاسكندرية'});
const repLogin=(await client.post('/api/auth/login').send({email:'offline-all-rep@test.local',password:'RepPassword123!'})).body;
const token=repLogin.token as string;
const repId=repLogin.user.id as string;
const auth={Authorization:`Bearer ${token}`};
// The office assigns the customer to this engineer — a visit can only open on his own slice of the book.
const customer=await client.post('/api/customers').set('Authorization',`Bearer ${admin}`).send({name:'عميل محاكاة كل الشغل',governorate:'الغربية',repId});
const customerId=(customer.body?.customer?.id ?? customer.body?.id) as string;
assert.ok(customerId,'the office book must hold a customer row before a visit can name one');
const start=await client.post('/api/shifts/start').set(auth).send({consentVersion:'1.0',deviceId:'offline-all-phone',location:{lat:31.2,lng:29.9,accuracy:8}});
assert.equal(start.status,200);const shift=start.body.shift.id as string;
// «يوم عمل» opened an hour ago so the whole offline stretch falls inside it.
const now=Date.now();
instance.store.run('UPDATE shifts SET started_at=? WHERE id=?',now-3600000,shift);
// The report's date is the office's today, read in a fixed offset that is never ahead of it.
const today=()=>new Date(now+2*3600000).toISOString().slice(0,10);

test('every kind of field work survives one network cut and arrives with the signal',async()=>{
 const queue=await createQueue();

 // ── The cut: everything below is recorded on the phone, nothing can leave it. ──
 const walkStart:GeoPoint={id:randomUUID(),shiftId:shift,lat:31.2,lng:29.9,accuracy:8,speed:null,heading:null,battery:null,recordedAt:now-180000};
 const walkEnd:GeoPoint={id:randomUUID(),shiftId:shift,lat:31.2006,lng:29.9004,accuracy:9,speed:1.2,heading:45,battery:64,recordedAt:now-120000};
 const visitId=randomUUID();
 const checkIn:VisitInput&{recordedAt:number}={id:visitId,customerId,purpose:'visit',notes:'زيارة سُجّلت بلا إشارة',location:{lat:31.2006,lng:29.9004,accuracy:9},deviceId:'offline-all-phone',recordedAt:now-110000};
 const report:ReportInput={id:randomUUID(),type:'note',title:'ملاحظة من الميدان',body:'كل شيء حُفظ على الهاتف أثناء القطع',customer:'عميل محاكاة كل الشغل',amount:null,location:{lat:31.2006,lng:29.9004,accuracy:9}};
 const checkOut={id:`checkout:${visitId}`,visitId,body:{outcome:'تمت الزيارة وسُلّمت التوصيات',notes:'',amount:null,location:{lat:31.2006,lng:29.9004,accuracy:9},recordedAt:now-60000} satisfies {body:CheckOutBody&{recordedAt:number}}};
 const daily:DailyReportInput={version:1,id:randomUUID(),engineerName:'مهندس المحاكاة الشاملة',reportDate:today(),leftAt:'08:00',returnedAt:'16:00',circumstances:'يوم عمل كامل بلا إشارة',visits:[{customerName:'عميل محاكاة كل الشغل',governorate:'الغربية',district:'',village:'',phone:'',areaFeddan:null,crops:'',recommendations:'ري موفّر',outcome:'تمت الزيارة'}],signedName:'مهندس المحاكاة الشاملة',confirmed:true,location:{lat:31.2,lng:29.9,accuracy:8}};
 // An «order» row left by an older build: sales are gone, so replay drops it, never sends it.
 const oldOrder={id:randomUUID(),title:'طلبية من نسخة قديمة'};

 const queued=[['location',walkStart],['location',walkEnd],['visit-checkin',checkIn],['report',report],['visit-checkout',checkOut],['daily-report',daily],['order',oldOrder]] as const;
 for(const [kind,payload] of queued)await queue.add(kind,payload);
 assert.equal(await queue.count(),7);
 assert.equal(await queue.count('visit-checkin'),1);
 assert.equal(await queue.count('visit-checkout'),1);
 assert.equal(await queue.count('report'),1);
 assert.equal(await queue.count('daily-report'),1);
 assert.equal(await queue.count('location'),2);
 assert.equal(await queue.count('order'),1);

 // ── With no signal: the senders fail the way a dead network fails — nothing is confirmed. ──
 const offline=()=>{throw Object.assign(new Error('لا يوجد اتصال'),{status:0});};
 const offlineSenders={
  checkIn:async()=>offline(),
  checkOut:async()=>offline(),
  report:async()=>offline(),
  dailyReport:async()=>offline(),
 };
 const firstPass=await replayOutboxActions((await queue.snapshot(null,200)).items,queue,offlineSenders,{});
 assert.equal(firstPass.sent,0,'a dead network confirms nothing');
 assert.equal(await replayLocationOutbox(await queue.listForReplay(200),queue,async()=>offline()),0);
 assert.equal(await queue.count(),6,'everything not yet with the office stays on the phone — except the legacy order row, which replay drops locally even with no signal');
 assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM visits')?.n,0);
 assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM reports')?.n,0);
 assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM daily_reports')?.n,0);
 assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM locations WHERE user_id=(SELECT id FROM users WHERE email=?)','offline-all-rep@test.local')?.n,1,'only the shift-opening fix has reached the server');

 // ── The signal returns: one flush, the real endpoints, the phone's own confirmation checks. ──
 const send=async(points:GeoPoint[])=>{const r=await client.post('/api/locations').set(auth).send({points});if(r.status!==200)throw Object.assign(new Error(r.body.error),{status:r.status,code:r.body.code});return r.body as {accepted:number;duplicates:number};};
 const senders={
  checkIn:async(visit:VisitInput&{recordedAt:number})=>{
   const r=await client.post('/api/visits/check-in').set(auth).send(visit);
   if(r.status>=400)throw Object.assign(new Error(r.body.error),{status:r.status,code:r.body.code});
   if(!confirmedCheckIn(visit,r.body))throw Object.assign(new Error('تعذر التأكد من تسجيل الزيارة.'),{status:503,code:'ACTION_CONFIRMATION_UNCERTAIN'});
   return r.body;
  },
  checkOut:async(visitId:string,body:CheckOutBody&{recordedAt:number})=>{
   const r=await client.post(`/api/visits/${visitId}/check-out`).set(auth).send(body);
   if(r.status>=400)throw Object.assign(new Error(r.body.error),{status:r.status,code:r.body.code});
   if(!confirmedCheckOut(visitId,body,r.body))throw Object.assign(new Error('تعذر التأكد من نتيجة الزيارة.'),{status:503,code:'ACTION_CONFIRMATION_UNCERTAIN'});
   return r.body;
  },
  report:async(value:ReportInput)=>{
   const r=await client.post('/api/reports').set(auth).send(value);
   if(r.status>=400)throw Object.assign(new Error(r.body.error),{status:r.status,code:r.body.code});
   if(!confirmedReport(value,r.body))throw Object.assign(new Error('تعذر التأكد من التقرير.'),{status:503,code:'ACTION_CONFIRMATION_UNCERTAIN'});
   return r.body;
  },
  dailyReport:async(value:DailyReportInput)=>{
   const r=await client.post('/api/daily-reports').set(auth).send(value);
   if(r.status>=400)throw Object.assign(new Error(r.body.error),{status:r.status,code:r.body.code});
   if(!confirmedDailyReport(value,r.body))throw Object.assign(new Error('تعذر التأكد من التقرير اليومي.'),{status:503,code:'ACTION_CONFIRMATION_UNCERTAIN'});
   return r.body;
  },
 };
 const secondPass=await replayOutboxActions((await queue.snapshot(null,200)).items,queue,senders,{});
assert.equal(secondPass.sent,4,'the visit, its result, the note and the signed day all go out in one flush; notice='+(secondPass.notice||''));
 assert.equal(await replayLocationOutbox(await queue.listForReplay(200),queue,send),2);
 assert.equal(await queue.count('visit-checkin'),0);
 assert.equal(await queue.count('visit-checkout'),0);
 assert.equal(await queue.count('report'),0);
 assert.equal(await queue.count('daily-report'),0);
 assert.equal(await queue.count('location'),0);
 assert.equal(await queue.count('order'),0,'the legacy order row is dropped by replay — sales are gone, holding it only nagged');
 assert.doesNotMatch(secondPass.notice??'',/نسخة تانية/,'dropping the dead kind is not surfaced as a warning');

 // ── What the office now holds: the whole stretch, with the times the phone kept. ──
 const visit=instance.store.get('SELECT status,outcome,checked_in_at,checked_out_at,customer_id,purpose FROM visits WHERE id=?',visitId) as Record<string,unknown>;
 assert.equal(visit.status,'closed');
 assert.equal(visit.outcome,checkOut.body.outcome);
 assert.equal(visit.checked_in_at,checkIn.recordedAt,'the check-in keeps the moment the phone recorded it');
 assert.equal(visit.checked_out_at,checkOut.body.recordedAt,'the check-out keeps the moment the phone recorded it');
 assert.equal(visit.customer_id,customerId);
 assert.equal(visit.purpose,'visit');

 const note=instance.store.get('SELECT type,title,body FROM reports WHERE id=?',report.id) as Record<string,unknown>;
 assert.equal(note.type,'note');
 assert.equal(note.title,report.title);
 assert.equal(note.body,report.body);

 const day=instance.store.get('SELECT report_date,engineer_name,signed_name,status FROM daily_reports WHERE id=?',daily.id) as Record<string,unknown>;
 assert.equal(day.report_date,today());
 assert.equal(day.engineer_name,daily.engineerName);
 assert.equal(day.signed_name,daily.signedName);
 assert.equal(day.status,'new');
 const listed=await client.get('/api/daily-reports').set(auth);
 assert.equal(listed.body.reports.length,1,'the manager list shows the signed day');
 assert.equal(listed.body.reports[0].id,daily.id);

 const fixes=instance.store.get('SELECT COUNT(*) AS n FROM locations WHERE user_id=(SELECT id FROM users WHERE email=?)','offline-all-rep@test.local')?.n;
 assert.equal(fixes,3,'both offline walk fixes landed beside the shift-opening one');
});
