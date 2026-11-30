import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import {createApp} from '../src/app.js';

const instance=createApp({dbPath:':memory:',production:false,timezone:'Africa/Cairo',adminEmail:'export-safety@example.test',adminPassword:'Password12345!'});
const client=request(instance.app),store=instance.store;
const login=await client.post('/api/auth/login').send({email:'export-safety@example.test',password:'Password12345!'});
assert.equal(login.status,200);const auth={Authorization:`Bearer ${login.body.token}`};
test.after(async()=>instance.close());

test('internal failures on report and export paths are logged but never returned as a client error',async()=>{
 const original=store.all, previous=console.error,logs:unknown[][]=[];
 try{
  store.all=function(sql:string,...args:any[]){
   if(sql.includes("SELECT * FROM users WHERE role='rep'") || sql.includes('FROM visits v'))throw new Error('private-db-/tmp/synthetic-secret');
   return original.call(store,sql,...args);
  };
  console.error=(...args:unknown[])=>logs.push(args);
  for(const path of ['/api/monthly?month=2026-03','/api/monthly.csv?month=2026-03','/api/monthly.xlsx?month=2026-03','/api/kpis.xlsx?from=2026-03-01&to=2026-03-02','/api/kpis.csv?from=2026-03-01&to=2026-03-02','/api/visits.xlsx?from=2026-03-01&to=2026-03-02']){
   const result=await client.get(path).set(auth);assert.equal(result.status,500,path);assert.deepEqual(result.body,{error:'حدث خطأ في الخادم. حاول مرة أخرى.'},path);assert.doesNotMatch(JSON.stringify(result.body),/synthetic-secret|private-db/);
  }
  assert.ok(logs.some(args=>args.some(item=>String(item).includes('synthetic-secret'))));
 }finally{store.all=original;console.error=previous;}
});

test('invalid dates and months remain clear 400s, and export authorization is unchanged',async()=>{
 for(const path of ['/api/monthly?month=wrong','/api/monthly.csv?month=2026-13','/api/monthly.xlsx?month=2026-00','/api/kpis.xlsx?from=2026-02-30','/api/visits.xlsx?from=2026-02-30']){
  const result=await client.get(path).set(auth);assert.equal(result.status,400,path);assert.ok(result.body.error,path);
 }
 for(const path of ['/api/monthly','/api/monthly.csv','/api/monthly.xlsx','/api/kpis.xlsx','/api/visits.xlsx'])assert.equal((await client.get(path)).status,401,path);
});
