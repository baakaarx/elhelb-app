import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import request from 'supertest';
import {createApp} from '../src/app.js';
import {tokenHash} from '../src/auth.js';
import {dayBounds,localDate} from '../src/geo.js';

test('partial cleanup failure warns admins, invalidates stale KPI caches and clears warning only after a successful retry',async(t)=>{
 const originalInterval=globalThis.setInterval;let sweep:(()=>void)|undefined;
 globalThis.setInterval=((callback:()=>void,ms?:number,...args:any[])=>{if(ms===3600000)sweep=callback;return originalInterval(callback,ms,...args);}) as typeof setInterval;
 let instance:ReturnType<typeof createApp>;
 try{instance=createApp({dbPath:':memory:',production:false,timezone:'Africa/Cairo',retentionDays:1,adminEmail:'cleanup-monitor@test.local',adminPassword:'Password12345!'});}finally{globalThis.setInterval=originalInterval;}
 const {store,app}=instance!;const client=request(app);
 try{
  assert.ok(sweep);const now=Date.now(),adminId=String(store.get("SELECT id FROM users WHERE role='admin'")?.id),repId=randomUUID(),shiftId=randomUUID(),token=randomBytes(32).toString('base64url');
  store.run('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)',tokenHash(token),adminId,now+3600000,now);
  const auth={Authorization:`Bearer ${token}`};
  store.run('INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES (?,?,?,?,?,?)',repId,'مهندس تجربة','cleanup-rep@test.local','hash','rep',now);
  const date=localDate('Africa/Cairo',now-3*86400000),at=dayBounds(date,'Africa/Cairo').start+3600000;
  store.run('INSERT INTO shifts(id,user_id,started_at,ended_at,consent_version,consent_at) VALUES (?,?,?,?,?,?)',shiftId,repId,at,at+600000,'1',at);
  for(const [lat,time] of [[31.2,at],[31.202,at+60000]])store.run("INSERT INTO locations(point_id,user_id,shift_id,lat,lng,accuracy,recorded_at,received_at,source) VALUES (?,?,?,?,?,?,?,?,'gps')",randomUUID(),repId,shiftId,lat,29.9,8,time,now);
  store.run("INSERT INTO audit_log(user_id,action,created_at) VALUES (?,?,?)",adminId,'old-test',1);
  store.run("INSERT INTO audit_log(user_id,action,created_at) VALUES (?,?,?)",adminId,'fresh-test',now);
  store.run("INSERT INTO reports(id,user_id,type,title,created_at) VALUES (?,?,?,?,?)",'old-cleanup-report',repId,'note','قديم',at);
  const repToken=randomBytes(32).toString('base64url');store.run('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)',tokenHash(repToken),repId,now+3600000,now);
  const url=`/api/kpis?from=${date}&to=${date}`;
  const first=await client.get(url).set(auth);assert.equal(first.status,200);assert.equal(first.body.rows.find((r:{repId:string})=>r.repId===repId).pointCount,2);
  assert.equal((await client.get('/api/overview').set(auth)).body.cleanupFailed,false);
  store.db.exec("CREATE TRIGGER stop_report_cleanup BEFORE DELETE ON reports BEGIN SELECT RAISE(ABORT,'synthetic cleanup failure'); END");
  const logs:unknown[][]=[];t.mock.method(console,'error',(...args:unknown[])=>logs.push(args));
  sweep!();
  assert.equal(store.get('SELECT COUNT(*) AS n FROM locations')?.n,0,'earlier statements already committed');
  assert.ok(store.get("SELECT 1 FROM reports WHERE id='old-cleanup-report'"),'failed statement left its row');
  assert.ok(store.get("SELECT 1 FROM audit_log WHERE action='old-test'"),'audit remains independently of cleanup');
  const failed=await client.get('/api/overview').set(auth);assert.equal(failed.status,200);assert.equal(failed.body.cleanupFailed,true);assert.doesNotMatch(JSON.stringify(failed.body),/synthetic cleanup failure/);
  const after=await client.get(url).set(auth);assert.equal(after.body.rows.find((r:{repId:string})=>r.repId===repId).pointCount,0,'cached KPI must not retain deleted locations');
  assert.ok(logs.some(line=>line.some(x=>String(x).includes('synthetic cleanup failure'))));
  assert.equal((await client.get('/api/overview')).status,401);
  assert.equal((await client.get('/api/overview').set({Authorization:`Bearer ${repToken}`})).status,403);
  store.db.exec('DROP TRIGGER stop_report_cleanup');sweep!();
  assert.equal((await client.get('/api/overview').set(auth)).body.cleanupFailed,false);
  assert.equal(store.get("SELECT 1 FROM reports WHERE id='old-cleanup-report'"),undefined,'other data retains its existing cleanup policy');
  assert.ok(store.get("SELECT 1 FROM audit_log WHERE action='old-test'"),'old audit survives a successful retry');
  assert.ok(store.get("SELECT 1 FROM audit_log WHERE action='fresh-test'"),'new audit survives');
 }finally{await instance!.close();}
});
