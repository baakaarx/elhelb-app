import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { insertDailyReport, newDailyReportSchema } from '../src/dailyReports.js';
import { localDate } from '../src/geo.js';
import { replayOutboxActions } from '../../mobile/src/outboxReplay.js';
import type { OutboxItem } from '../../mobile/src/types.js';

const instance=createApp({dbPath:':memory:',production:false,adminEmail:'audit-report@test.local',adminPassword:'Password12345!',loginRateLimit:{windowMs:60000,limit:5000},loginAccountLimit:500});
const {app,store}=instance, client=request(app);test.after(async()=>instance.close());
const adminToken=(await client.post('/api/auth/login').send({email:'audit-report@test.local',password:'Password12345!'})).body.token;
const admin={Authorization:`Bearer ${adminToken}`};
async function makeRep(){const email=`${randomUUID()}@test.local`, password='Password12345!';const made=await client.post('/api/reps').set(admin).send({name:'مهندس الاختبار',email,password,region:'الإسكندرية'});assert.equal(made.status,201);const token=(await client.post('/api/auth/login').send({email,password})).body.token;return {id:made.body.user.id as string,auth:{Authorization:`Bearer ${token}`}};}
const rep=await makeRep(), other=await makeRep();
const today=localDate('Africa/Cairo');
const quick=(id=randomUUID())=>({id,type:'note',title:'تقرير اختبار',body:'محتوى',customer:'عميل',amount:null,location:{lat:31.2,lng:29.9,accuracy:8}});
const daily=(id=randomUUID())=>({version:1,id,engineerName:'مهندس اختبار',reportDate:today,leftAt:'',returnedAt:'',circumstances:'',signedName:'مهندس اختبار',confirmed:true,location:null,visits:[{customerName:'عميل اختبار',governorate:'',district:'',village:'',phone:'',areaFeddan:null,crops:'',recommendations:'',outcome:''}]});

test('quick report retry compares all data; failed audit rolls back report',async()=>{
 const body=quick();store.db.exec("CREATE TRIGGER fail_report_audit BEFORE INSERT ON audit_log WHEN NEW.action='report.create' BEGIN SELECT RAISE(ABORT,'audit failure'); END");
 try{assert.equal((await client.post('/api/reports').set(rep.auth).send(body)).status,500);assert.equal(store.get('SELECT id FROM reports WHERE id=?',body.id),undefined);}finally{store.db.exec('DROP TRIGGER fail_report_audit');}
 assert.equal((await client.post('/api/reports').set(rep.auth).send(body)).status,201);
 assert.equal((await client.post('/api/reports').set(rep.auth).send(body)).body.duplicate,true);
 const changed=await client.post('/api/reports').set(rep.auth).send({...body,body:'محتوى مختلف'});assert.equal(changed.status,409);assert.equal(changed.body.code,'REPORT_ID_IN_USE');
 assert.equal((await client.post('/api/reports').set(other.auth).send(body)).status,409);
});

test('daily report and audit are atomic, matching retries succeed, changed data is refused',async()=>{
 const body=daily();store.db.exec("CREATE TRIGGER fail_daily_audit BEFORE INSERT ON audit_log WHEN NEW.action='daily_report.create' BEGIN SELECT RAISE(ABORT,'audit failure'); END");
 try{assert.equal((await client.post('/api/daily-reports').set(rep.auth).send(body)).status,500);assert.equal(store.get('SELECT id FROM daily_reports WHERE id=?',body.id),undefined);assert.equal(store.get('SELECT id FROM daily_report_visits WHERE report_id=?',body.id),undefined);}finally{store.db.exec('DROP TRIGGER fail_daily_audit');}
 assert.equal((await client.post('/api/daily-reports').set(rep.auth).send(body)).status,201);
 assert.equal((await client.post('/api/daily-reports').set(rep.auth).send(body)).body.duplicate,true);
 assert.equal((await client.post('/api/daily-reports').set(rep.auth).send({...body,visits:[{...body.visits[0],outcome:'نتيجة مختلفة'}]})).body.code,'DAILY_REPORT_ID_IN_USE');
 assert.equal((await client.post('/api/daily-reports').set(rep.auth).send(daily())).body.code,'DAILY_REPORT_EXISTS');
 assert.equal((await client.post('/api/daily-reports').set(other.auth).send(body)).status,409);
});

test('a concurrent same-day report or a foreign id is not duplicated or exposed',async()=>{
 const actor=await makeRep(), body=daily(), already=daily(), transaction=store.transaction.bind(store);
 store.transaction=fn=>{insertDailyReport(store,actor.id,null,newDailyReportSchema.parse(already),Date.now(),'Africa/Cairo');transaction(fn);};
 let response;try{response=await client.post('/api/daily-reports').set(actor.auth).send(body);}finally{store.transaction=transaction;}
 assert.equal(response.status,409);assert.equal(response.body.code,'DAILY_REPORT_EXISTS');assert.equal(store.get('SELECT id FROM daily_reports WHERE id=?',body.id),undefined);
 const newcomer=await makeRep(), collision=daily();
 store.transaction=fn=>{insertDailyReport(store,other.id,null,newDailyReportSchema.parse(collision),Date.now(),'Africa/Cairo');transaction(fn);};
 try{response=await client.post('/api/daily-reports').set(newcomer.auth).send(collision);}finally{store.transaction=transaction;}
 assert.equal(response.status,409);assert.equal(response.body.report,undefined);
});

test('report review and delete roll back with audit failures, including daily visits',async()=>{
 const actor=await makeRep(), q=quick(), d=daily();
 assert.equal((await client.post('/api/reports').set(actor.auth).send(q)).status,201);
 assert.equal((await client.post('/api/daily-reports').set(actor.auth).send(d)).status,201);
 const cases=[
  {action:'report.review',send:()=>client.patch(`/api/reports/${q.id}`).set(admin).send({status:'reviewed'}),check:()=>assert.equal(store.get('SELECT status FROM reports WHERE id=?',q.id)?.status,'new')},
  {action:'daily_report.review',send:()=>client.patch(`/api/daily-reports/${d.id}`).set(admin).send({status:'reviewed'}),check:()=>assert.equal(store.get('SELECT status FROM daily_reports WHERE id=?',d.id)?.status,'new')},
  {action:'report.delete',send:()=>client.delete(`/api/reports/${q.id}`).set(admin),check:()=>assert.ok(store.get('SELECT id FROM reports WHERE id=?',q.id))},
  {action:'daily_report.delete',send:()=>client.delete(`/api/daily-reports/${d.id}`).set(admin),check:()=>{assert.ok(store.get('SELECT id FROM daily_reports WHERE id=?',d.id));assert.ok(store.get('SELECT id FROM daily_report_visits WHERE report_id=?',d.id));}},
 ];
 for(const c of cases){store.db.exec(`CREATE TRIGGER fail_report_edit_audit BEFORE INSERT ON audit_log WHEN NEW.action='${c.action}' BEGIN SELECT RAISE(ABORT,'audit failure'); END`);try{assert.equal((await c.send()).status,500);c.check();}finally{store.db.exec('DROP TRIGGER fail_report_edit_audit');}}
 assert.equal(store.get('SELECT COUNT(*) AS n FROM report_deletion_guards WHERE id_digest IN (report_id_digest(?),report_id_digest(?))',q.id,d.id)?.n,0);
 // A failure to write the permanent guard must also roll back the deletion and audit.
 for(const [path,id,table] of [['reports',q.id,'reports'],['daily-reports',d.id,'daily_reports']] as const){
  store.db.exec("CREATE TRIGGER fail_report_guard BEFORE INSERT ON report_deletion_guards BEGIN SELECT RAISE(ABORT,'guard failure'); END");
  try{assert.equal((await client.delete(`/api/${path}/${id}`).set(admin)).status,500);assert.ok(store.get(`SELECT id FROM ${table} WHERE id=?`,id));}
  finally{store.db.exec('DROP TRIGGER fail_report_guard');}
 }
 for(const [path,id,action] of [['reports',q.id,'report.review'],['daily-reports',d.id,'daily_report.review']]){
  assert.equal((await client.patch(`/api/${path}/${id}`).set(admin).send({status:'reviewed'})).status,200);
  assert.equal((await client.patch(`/api/${path}/${id}`).set(admin).send({status:'reviewed'})).status,200);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM audit_log WHERE action=? AND metadata LIKE ?',action,`%${id}%`)?.n,1);
 }
});

test('an already saved daily report can be confirmed after the retention window without creating an old report',async()=>{
 const actor=await makeRep(), body={...daily(),reportDate:'2020-01-01'};
 insertDailyReport(store,actor.id,null,newDailyReportSchema.parse(body),Date.now(),'Africa/Cairo');
 const retry=await client.post('/api/daily-reports').set(actor.auth).send(body);
 assert.equal(retry.status,200);assert.equal(retry.body.duplicate,true);assert.equal(retry.body.report.id,body.id);
 const changed=await client.post('/api/daily-reports').set(actor.auth).send({...body,circumstances:'بيانات مختلفة'});
 assert.equal(changed.status,409);assert.equal(changed.body.code,'DAILY_REPORT_ID_IN_USE');
 const foreign=await client.post('/api/daily-reports').set(other.auth).send(body);assert.equal(foreign.status,409);assert.equal(foreign.body.report,undefined);
 const fresh=await client.post('/api/daily-reports').set(actor.auth).send({...body,id:randomUUID()});assert.equal(fresh.status,422);
 assert.equal(store.get('SELECT COUNT(*) AS n FROM daily_reports WHERE user_id=?',actor.id)?.n,1);
});

test('deleted reports do not reappear when a saved phone request is replayed',async()=>{
 const actor=await makeRep();const q=quick(),d=daily();
 for(const [path,body] of [['reports',q],['daily-reports',d]] as const){
  assert.equal((await client.post(`/api/${path}`).set(actor.auth).send(body)).status,201);
  assert.equal((await client.delete(`/api/${path}/${body.id}`).set(admin)).status,200);
  for(const auth of [actor.auth,other.auth]){
   const retry=await client.post(`/api/${path}`).set(auth).send(body);
   assert.equal(retry.status,409,`${path}: ${JSON.stringify(retry.body)}`);
   assert.equal(retry.body.code,'REPORT_DELETED');assert.equal(retry.body.report,undefined);
  }
  const table=path==='reports'?'reports':'daily_reports';
  assert.equal(store.get(`SELECT id FROM ${table} WHERE id=?`,body.id),undefined);
 }
 // The office can remove an incorrect report and the engineer can still submit a new one.
 assert.equal((await client.post('/api/reports').set(actor.auth).send(quick())).status,201);
 assert.equal((await client.post('/api/daily-reports').set(actor.auth).send(daily())).status,201);
});

test('office-deleted reports stay deleted even if old audit delete records are absent',async()=>{
 const actor=await makeRep(),q=quick(),d=daily();
 for(const [path,body,action] of [['reports',q,'report.delete'],['daily-reports',d,'daily_report.delete']] as const){
  assert.equal((await client.post(`/api/${path}`).set(actor.auth).send(body)).status,201);
  assert.equal((await client.delete(`/api/${path}/${body.id}`).set(admin)).status,200);
  store.run("UPDATE audit_log SET created_at=1 WHERE action=? AND json_valid(metadata) AND json_extract(metadata,'$.reportId')=?",action,body.id);
 }
 store.cleanup(365);
 for(const [path,body,action,table] of [['reports',q,'report.delete','reports'],['daily-reports',d,'daily_report.delete','daily_reports']] as const){
  assert.ok(store.get("SELECT id FROM audit_log WHERE action=? AND json_valid(metadata) AND json_extract(metadata,'$.reportId')=?",action,body.id),'cleanup preserves audit');
  // Simulate history deleted by an older version; the separate guard must still work.
  store.run("DELETE FROM audit_log WHERE action=? AND json_valid(metadata) AND json_extract(metadata,'$.reportId')=?",action,body.id);
  assert.equal(store.get("SELECT id FROM audit_log WHERE action=? AND json_valid(metadata) AND json_extract(metadata,'$.reportId')=?",action,body.id),undefined);
  const replies=await Promise.all(Array.from({length:5},()=>client.post(`/api/${path}`).set(actor.auth).send(body)));
  assert.ok(replies.every(r=>r.status===409 && r.body.code==='REPORT_DELETED'));
  assert.equal(store.get(`SELECT id FROM ${table} WHERE id=?`,body.id),undefined);
 }
 assert.equal((await client.post('/api/reports').set(actor.auth).send(quick())).status,201);
 assert.equal((await client.post('/api/daily-reports').set(actor.auth).send(daily())).status,201);
});

test('a deletion guard blocks only its own report type',async()=>{
 const actor=await makeRep(), id=randomUUID(),q=quick(id),d=daily(id);
 assert.equal((await client.post('/api/reports').set(actor.auth).send(q)).status,201);
 assert.equal((await client.delete(`/api/reports/${id}`).set(admin)).status,200);
 assert.equal((await client.post('/api/daily-reports').set(actor.auth).send(d)).status,201);
 assert.equal((await client.post('/api/reports').set(actor.auth).send(q)).body.code,'REPORT_DELETED');
});

test('five concurrent replays of a deleted report never recreate it',async()=>{
 const actor=await makeRep(), body=quick();
 assert.equal((await client.post('/api/reports').set(actor.auth).send(body)).status,201);
 assert.equal((await client.delete(`/api/reports/${body.id}`).set(admin)).status,200);
 const results=await Promise.all(Array.from({length:5},()=>client.post('/api/reports').set(actor.auth).send(body)));
 assert.ok(results.every(r=>r.status===409 && r.body.code==='REPORT_DELETED'));
 assert.equal(store.get('SELECT id FROM reports WHERE id=?',body.id),undefined);
 assert.equal(store.get("SELECT COUNT(*) AS n FROM audit_log WHERE action='report.create' AND json_extract(metadata,'$.reportId')=?",body.id)?.n,1);
});

test('replay retains reports deleted at the office and displays their rejection',async()=>{
 const actor=await makeRep(),q=quick(),d=daily();
 for(const [path,body] of [['reports',q],['daily-reports',d]] as const){
  assert.equal((await client.post(`/api/${path}`).set(actor.auth).send(body)).status,201);
  assert.equal((await client.delete(`/api/${path}/${body.id}`).set(admin)).status,200);
 }
 const rows:OutboxItem[]=[{key:q.id,kind:'report',payload:JSON.stringify(q),createdAt:1,attempts:0,rejected:false},
  {key:d.id,kind:'daily-report',payload:JSON.stringify(d),createdAt:2,attempts:0,rejected:false}];
 const saved=new Map(rows.map(r=>[r.key,{...r}]));
 const queue={async remove(id:string){saved.delete(id);},async bump(id:string){saved.get(id)!.attempts++;},async reject(id:string){saved.get(id)!.rejected=true;},async unreject(id:string){saved.get(id)!.rejected=false;}};
 const upload=async(path:string,body:unknown)=>{const r=await client.post(path).set(actor.auth).send(body);if(r.status>=400)throw Object.assign(new Error(r.body.error),{status:r.status,code:r.body.code});return r.body;};
 const result=await replayOutboxActions(rows,queue,{checkIn:async()=>{},checkOut:async()=>{},createOrder:async()=>{},report:body=>upload('/api/reports',body),dailyReport:body=>upload('/api/daily-reports',body)});
 assert.equal(result.sent,0);assert.match(result.notice!,/حُذف من سجل المكتب/);
 for(const row of rows){assert.equal(saved.get(row.key)?.rejected,true);assert.equal(saved.get(row.key)?.payload,row.payload);assert.equal(saved.get(row.key)?.attempts,1);}
});
