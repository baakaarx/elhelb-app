import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { localDate } from '../src/geo.js';

const instance=createApp({dbPath:':memory:',production:false,adminEmail:'retention-guard@test.local',adminPassword:'Password12345!',loginRateLimit:{windowMs:60000,limit:5000},loginAccountLimit:500});
const {store,app}=instance,client=request(app);
test.after(async()=>instance.close());
const adminToken=(await client.post('/api/auth/login').send({email:'retention-guard@test.local',password:'Password12345!'})).body.token;
const admin={Authorization:`Bearer ${adminToken}`};
async function rep(){const email=`${randomUUID()}@test.local`,password='Password12345!';const r=await client.post('/api/reps').set(admin).send({name:'مهندس اختبار',email,password,region:'القاهرة'});assert.equal(r.status,201);return {id:r.body.user.id,email,auth:{Authorization:`Bearer ${(await client.post('/api/auth/login').send({email,password})).body.token}`}};}
const quick=()=>({id:randomUUID(),type:'note',title:'تقرير اختبار',body:'محتوى',customer:'عميل',amount:null,location:null});
const daily=()=>({version:1,id:randomUUID(),engineerName:'مهندس اختبار',reportDate:localDate('Africa/Cairo'),leftAt:'',returnedAt:'',circumstances:'',signedName:'مهندس اختبار',confirmed:true,location:null,visits:[{customerName:'عميل اختبار',governorate:'',district:'',village:'',phone:'',areaFeddan:null,crops:'',recommendations:'',outcome:''}]});
async function makeReports(auth:{Authorization:string}){const q=quick(),d=daily();for(const [path,body] of [['reports',q],['daily-reports',d]] as const)assert.equal((await client.post(`/api/${path}`).set(auth).send(body)).status,201);return {q,d};}
async function noReplay(auth:{Authorization:string},q:ReturnType<typeof quick>,d:ReturnType<typeof daily>){for(const [path,body] of [['reports',q],['daily-reports',d]] as const){const r=await client.post(`/api/${path}`).set(auth).send(body);assert.equal(r.status,409);assert.equal(r.body.code,'REPORT_DELETED');}}

test('retention cleanup guards both report types against replay and preserves newer reports',async()=>{
 const actor=await rep(),{q,d}=await makeReports(actor.auth),fresh=quick();assert.equal((await client.post('/api/reports').set(actor.auth).send(fresh)).status,201);
 store.run('UPDATE reports SET created_at=1 WHERE id=?',q.id);store.run('UPDATE daily_reports SET created_at=1 WHERE id=?',d.id);
 store.cleanup(365);assert.equal(store.get('SELECT id FROM reports WHERE id=?',q.id),undefined);assert.equal(store.get('SELECT id FROM daily_reports WHERE id=?',d.id),undefined);assert.ok(store.get('SELECT id FROM reports WHERE id=?',fresh.id));
 await noReplay(actor.auth,q,d);
});

test('account deletion guards cascaded reports, blocks replay from a different account',async()=>{
 const actor=await rep(),other=await rep(),{q,d}=await makeReports(actor.auth);
 assert.equal((await client.delete(`/api/reps/${actor.id}`).set(admin).send({confirm:true})).status,200);
 assert.equal(store.get('SELECT id FROM reports WHERE id=?',q.id),undefined);assert.equal(store.get('SELECT id FROM daily_reports WHERE id=?',d.id),undefined);
 await noReplay(other.auth,q,d);assert.equal((await client.post('/api/reports').set(other.auth).send(quick())).status,201);
});

test('guard storage failure rolls back retention statement and whole account deletion',async()=>{
 const actor=await rep(),{q,d}=await makeReports(actor.auth);
 store.run('UPDATE reports SET created_at=1 WHERE id=?',q.id);store.run('UPDATE daily_reports SET created_at=1 WHERE id=?',d.id);
 store.db.exec("CREATE TRIGGER fail_retention_guard BEFORE INSERT ON report_deletion_guards BEGIN SELECT RAISE(ABORT,'guard failure'); END");
 try{
  assert.throws(()=>store.cleanup(365),/guard failure/);
  assert.ok(store.get('SELECT id FROM reports WHERE id=?',q.id));assert.ok(store.get('SELECT id FROM daily_reports WHERE id=?',d.id));
  assert.equal((await client.delete(`/api/reps/${actor.id}`).set(admin).send({confirm:true})).status,500);
  assert.ok(store.get('SELECT id FROM users WHERE id=?',actor.id));assert.ok(store.get('SELECT id FROM reports WHERE id=?',q.id));assert.ok(store.get('SELECT id FROM daily_reports WHERE id=?',d.id));
 }finally{store.db.exec('DROP TRIGGER fail_retention_guard');}
 assert.equal((await client.delete(`/api/reps/${actor.id}`).set(admin).send({confirm:true})).status,200);
});


test('self-erasure also fences both reports and new sessions cannot replay them',async()=>{
 const actor=await rep(),other=await rep(),{q,d}=await makeReports(actor.auth);
 assert.equal((await client.delete('/api/me').set(actor.auth).send({confirm:true,email:actor.email})).status,200);
 await noReplay(other.auth,q,d);assert.equal(store.get('SELECT id FROM users WHERE id=?',actor.id),undefined);
});

test('daily cleanup does not delete its report when creating its guard fails',async()=>{
 const actor=await rep(),{d}=await makeReports(actor.auth);store.run('UPDATE daily_reports SET created_at=1 WHERE id=?',d.id);
 store.db.exec("CREATE TRIGGER fail_daily_guard BEFORE INSERT ON report_deletion_guards WHEN NEW.action='daily_report.delete' BEGIN SELECT RAISE(ABORT,'guard failure'); END");
 try{assert.throws(()=>store.cleanup(365),/guard failure/);assert.ok(store.get('SELECT id FROM daily_reports WHERE id=?',d.id));assert.ok(store.get('SELECT id FROM daily_report_visits WHERE report_id=?',d.id));}
 finally{store.db.exec('DROP TRIGGER fail_daily_guard');}
 store.cleanup(365);assert.ok(store.get("SELECT 1 FROM report_deletion_guards WHERE action='daily_report.delete' AND id_digest=report_id_digest(?)",d.id));
});


test('guard is scoped to the report kind',async()=>{
 const actor=await rep(),other=await rep(),q=quick();assert.equal((await client.post('/api/reports').set(actor.auth).send(q)).status,201);
 store.run('UPDATE reports SET created_at=1 WHERE id=?',q.id);store.cleanup(365);
 const d={...daily(),id:q.id};assert.equal((await client.post('/api/daily-reports').set(other.auth).send(d)).status,201);
});

test('upgrading an existing database installs triggers and unknown external connections fail closed',()=>{
 const dir=mkdtempSync(join(tmpdir(),'report-guards-upgrade-')),path=join(dir,'db.sqlite'),id=randomUUID();
 try{
  let db=new Store(path);db.run("INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES('rep','Rep','rep@test','hash','rep',1)");
  db.run("INSERT INTO reports(id,user_id,type,title,created_at) VALUES(?,'rep','note','test',1)",id);
  db.db.exec('DROP TRIGGER guard_deleted_report; DROP TRIGGER guard_deleted_daily_report');db.close();
  db=new Store(path);db.close();
  const external=new DatabaseSync(path);try{assert.throws(()=>external.prepare('DELETE FROM reports WHERE id=?').run(id),/report_id_digest/);assert.ok(external.prepare('SELECT id FROM reports WHERE id=?').get(id));}finally{external.close();}
  db=new Store(path);try{db.cleanup(365);assert.ok(db.get("SELECT 1 FROM report_deletion_guards WHERE action='report.delete' AND id_digest=report_id_digest(?)",id));}finally{db.close();}
 }finally{rmSync(dir,{recursive:true,force:true});}
});
