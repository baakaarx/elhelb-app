import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/db.js';
import request from 'supertest';
import { createApp } from '../src/app.js';

const instance=createApp({dbPath:':memory:',production:false,adminEmail:'settle-admin@test.local',adminPassword:'Password12345!',loginRateLimit:{windowMs:60000,limit:5000},loginAccountLimit:500});
const client=request(instance.app),store=instance.store;
test.after(async()=>instance.close());
const token=(await client.post('/api/auth/login').send({email:'settle-admin@test.local',password:'Password12345!'})).body.token;
const admin={Authorization:`Bearer ${token}`};
const customer=(await client.post('/api/customers').set(admin).send({name:'عميل تأمين الدفعة'})).body.customer.id;
assert.equal((await client.post('/api/sales/opening').set(admin).send({id:randomUUID(),customerId:customer,amount:1000})).status,201);
const receipt=()=>({id:randomUUID(),customerId:customer,amount:10});
const settle=(id:string,auth=admin)=>client.post('/api/sales/receipts/settle-rejection').set(auth).send({id});
const send=(body:object)=>client.post('/api/sales/receipts').set(admin).send(body);

test('a rejected receipt can be fenced atomically before delayed arrivals and rechecked',async()=>{
 const body=receipt();const r=await settle(body.id);
 assert.deepEqual(r.body,{ok:true,state:'cancelled',requestId:body.id});assert.equal(r.status,200);
 const again=await settle(body.id);assert.deepEqual(again.body,r.body);
 const late=await Promise.all(Array.from({length:5},()=>send(body)));
 assert.ok(late.every(x=>x.status===409&&x.body.code==='REQUEST_CANCELLED'));
 assert.equal(store.get('SELECT id FROM office_receipts_v1 WHERE id=?',body.id),undefined);
 assert.equal((await send(receipt())).status,201);
});

test('settlement never cancels or claims to match an already recorded receipt',async()=>{
 const body=receipt();assert.equal((await send(body)).status,201);
 const r=await settle(body.id);assert.deepEqual(r.body,{ok:true,state:'recorded',requestId:body.id});
 assert.equal((await send(body)).body.duplicate,true);
 assert.equal(store.get('SELECT id FROM cancelled_receipts_v1 WHERE id=?',body.id),undefined);
});

test('settlement requires an office session and fails closed if writing its guard or audit fails',async()=>{
 assert.equal((await client.post('/api/sales/receipts/settle-rejection').send({id:randomUUID()})).status,401);
 assert.equal((await settle('not-a-uuid')).status,400);
 for(const trigger of [
  "CREATE TRIGGER fail_receipt_seal BEFORE INSERT ON cancelled_receipts_v1 BEGIN SELECT RAISE(ABORT,'guard failure'); END",
  "CREATE TRIGGER fail_receipt_seal BEFORE INSERT ON audit_log WHEN NEW.action='sales.receipt_cancelled' BEGIN SELECT RAISE(ABORT,'audit failure'); END",
 ]){
  const body=receipt();store.db.exec(trigger);
  try{assert.equal((await settle(body.id)).status,500);}finally{store.db.exec('DROP TRIGGER fail_receipt_seal');}
  assert.equal(store.get('SELECT id FROM cancelled_receipts_v1 WHERE id=?',body.id),undefined);
  assert.equal((await send(body)).status,201);
 }
});

test('a guard cannot be re-confirmed by a different account and warehouse staff cannot use sales',async()=>{
 const staff=await client.post('/api/staff').set(admin).send({name:'موظف تأكيد آخر',email:'other-settlement@test.local',password:'Password12345!',accessScope:'full'});assert.equal(staff.status,201);
 const otherToken=(await client.post('/api/auth/login').send({email:'other-settlement@test.local',password:'Password12345!'})).body.token;
 const other={Authorization:`Bearer ${otherToken}`},body=receipt();
 assert.equal((await settle(body.id)).body.state,'cancelled');
 const conflict=await settle(body.id,other);assert.equal(conflict.status,409);assert.equal(conflict.body.code,'REQUEST_CONFLICT');
 const warehouse=await client.post('/api/staff').set(admin).send({name:'مسؤول مخازن تأكيد',email:'warehouse-settlement@test.local',password:'Password12345!',accessScope:'warehouse'});assert.equal(warehouse.status,201);
 const whToken=(await client.post('/api/auth/login').send({email:'warehouse-settlement@test.local',password:'Password12345!'})).body.token;
 assert.equal((await settle(randomUUID(),{Authorization:`Bearer ${whToken}`})).status,403);
});

test('a guard committed just before the receipt lock prevents the write',async()=>{
 const body=receipt(),original=store.transaction.bind(store);
 store.transaction=fn=>{store.run('INSERT INTO cancelled_receipts_v1(id,actor_id,created_at) VALUES (?,?,?)',body.id,'other-runtime',Date.now());original(fn);};
 try{const result=await send(body);assert.equal(result.status,409);assert.equal(result.body.code,'REQUEST_CANCELLED');}
 finally{store.transaction=original;}
 assert.equal(store.get('SELECT id FROM office_receipts_v1 WHERE id=?',body.id),undefined);
});

test('a cancellation guard survives retention cleanup and reopening an existing database',()=>{
 const dir=mkdtempSync(join(tmpdir(),'receipt-seal-')),path=join(dir,'test.sqlite'),id=randomUUID();
 try{
  let db=new Store(path);db.run('INSERT INTO cancelled_receipts_v1(id,actor_id,created_at) VALUES(?,?,?)',id,'actor',1);db.cleanup(1);db.close();
  db=new Store(path);try{assert.ok(db.get('SELECT id FROM cancelled_receipts_v1 WHERE id=?',id));}finally{db.close();}
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('a cancellation or a receipt wins under the same transaction lock, never both',async()=>{
 for(let i=0;i<5;i++){
  const body=receipt();const [saved,settled]=await Promise.all([send(body),settle(body.id)]);
  assert.equal(settled.status,200);
  if(settled.body.state==='recorded'){assert.equal(saved.status,201);assert.equal(store.get('SELECT id FROM cancelled_receipts_v1 WHERE id=?',body.id),undefined);}
  else {assert.equal(settled.body.state,'cancelled');assert.equal(saved.status,409);assert.equal(saved.body.code,'REQUEST_CANCELLED');assert.equal(store.get('SELECT id FROM office_receipts_v1 WHERE id=?',body.id),undefined);}
 }
});
