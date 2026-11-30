import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import request from 'supertest';
import {Store} from '../src/db.js';
import {createApp} from '../src/app.js';

test('audit remains after repeated retention sweeps and reopening while other old data is cleaned',()=>{
 const dir=mkdtempSync(join(tmpdir(),'elhelp-audit-retention-')),path=join(dir,'test.sqlite');
 try{
  let store=new Store(path);const user=randomUUID(),shift=randomUUID(),old=Date.now()-3*86400000;
  store.run('INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES (?,?,?,?,?,?)',user,'اختبار','audit-retention@test.local','x','rep',old);
  store.run('INSERT INTO shifts(id,user_id,started_at,ended_at,consent_version,consent_at) VALUES (?,?,?,?,?,?)',shift,user,old,old+1000,'1',old);
  store.run("INSERT INTO locations(point_id,user_id,shift_id,lat,lng,accuracy,recorded_at,received_at,source) VALUES (?,?,?,?,?,?,?,?,'gps')",randomUUID(),user,shift,31,30,8,old,old);
  store.run("INSERT INTO reports(id,user_id,type,title,created_at) VALUES (?,?,?,?,?)",'old-report',user,'note','قديم',old);
  store.run("INSERT INTO audit_log(user_id,action,created_at,metadata) VALUES (?,?,?,?)",user,'shift.start',old,JSON.stringify({lat:31,lng:30}));
  store.cleanup(1);store.cleanup(1);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM locations')?.n,0);
  assert.equal(store.get('SELECT id FROM reports WHERE id=?','old-report'),undefined);
  assert.ok(store.get("SELECT id FROM audit_log WHERE user_id=? AND action='shift.start'",user));
  store.close();store=new Store(path);
  try{store.cleanup(1);assert.ok(store.get("SELECT id FROM audit_log WHERE user_id=? AND action='shift.start'",user));}finally{store.close();}
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('public privacy and deletion pages disclose indefinite audit retention and possible sensitive metadata',async()=>{
 const instance=createApp({dbPath:':memory:',production:false,retentionDays:30,adminEmail:'audit-privacy@test.local',adminPassword:'Password12345!'});
 try{
  for(const path of ['/privacy','/delete-account']){
   const response=await request(instance.app).get(path);assert.equal(response.status,200);
   assert.match(response.text,/سجل التدقيق[\s\S]*بلا حذف تلقائي/);
   assert.match(response.text,/إحداثيات/);
  }
 }finally{await instance.close();}
});
