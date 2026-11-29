import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import request from 'supertest';
import {Store} from '../src/db.js';
import {createApp} from '../src/app.js';

const instance=createApp({dbPath:':memory:',production:false,adminEmail:'opening-guard@test.local',adminPassword:'Password12345!',loginRateLimit:{windowMs:60000,limit:5000},loginAccountLimit:500});
const client=request(instance.app),store=instance.store;
test.after(async()=>instance.close());
const token=(await client.post('/api/auth/login').send({email:'opening-guard@test.local',password:'Password12345!'})).body.token;
const admin={Authorization:`Bearer ${token}`};
async function opening(){
 const result=await client.post('/api/customers').set(admin).send({name:`عميل حماية المديونية ${randomUUID()}`});assert.equal(result.status,201);
 return {id:randomUUID(),customerId:result.body.customer.id,amount:100};
}
const settle=(id:string,auth=admin)=>client.post('/api/sales/opening/settle-rejection').set(auth).send({id});
const send=(body:object)=>client.post('/api/sales/opening').set(admin).send(body);

test('fence a rejected opening under lock before delayed arrivals, including zero opening',async()=>{
 for(const amount of [100,0]){
  const body={...await opening(),amount};const r=await settle(body.id);assert.equal(r.status,200);assert.deepEqual(r.body,{ok:true,state:'cancelled',requestId:body.id});
  assert.deepEqual((await settle(body.id)).body,r.body);
  const late=await Promise.all(Array.from({length:5},()=>send(body)));
  assert.ok(late.every(x=>x.status===409&&x.body.code==='REQUEST_CANCELLED'));
  assert.equal(store.get('SELECT id FROM office_debts_v1 WHERE id=?',body.id),undefined);
  assert.equal((await send({...body,id:randomUUID()})).status,201);
 }
});

test('already recorded opening is not cancelled and still matches only its own data',async()=>{
 const body=await opening();assert.equal((await send(body)).status,201);
 const r=await settle(body.id);assert.deepEqual(r.body,{ok:true,state:'recorded',requestId:body.id});
 assert.equal((await send(body)).body.duplicate,true);assert.equal((await send({...body,amount:200})).body.code,'REQUEST_CONFLICT');
 assert.equal(store.get('SELECT id FROM cancelled_openings_v1 WHERE id=?',body.id),undefined);
});

test('settlement requires office access and rolls back if guard or audit cannot be written',async()=>{
 assert.equal((await client.post('/api/sales/opening/settle-rejection').send({id:randomUUID()})).status,401);
 assert.equal((await settle('invalid')).status,400);
 for(const sql of ["CREATE TRIGGER fail_opening_seal BEFORE INSERT ON cancelled_openings_v1 BEGIN SELECT RAISE(ABORT,'guard failure'); END","CREATE TRIGGER fail_opening_seal BEFORE INSERT ON audit_log WHEN NEW.action='sales.opening_cancelled' BEGIN SELECT RAISE(ABORT,'audit failure'); END"]){
  const body=await opening();store.db.exec(sql);
  try{assert.equal((await settle(body.id)).status,500);}finally{store.db.exec('DROP TRIGGER fail_opening_seal');}
  assert.equal(store.get('SELECT id FROM cancelled_openings_v1 WHERE id=?',body.id),undefined);assert.equal((await send(body)).status,201);
 }
});

test('guard belongs to office actor and is not a receipt guard',async()=>{
 const staff=await client.post('/api/staff').set(admin).send({name:'مسؤول مديونيات آخر',email:'opening-other@test.local',password:'Password12345!',accessScope:'full'});assert.equal(staff.status,201);
 const other={Authorization:`Bearer ${(await client.post('/api/auth/login').send({email:'opening-other@test.local',password:'Password12345!'})).body.token}`};
 const warehouse=await client.post('/api/staff').set(admin).send({name:'مسؤول مخزن آخر',email:'opening-wh@test.local',password:'Password12345!',accessScope:'warehouse'});assert.equal(warehouse.status,201);
 const wh={Authorization:`Bearer ${(await client.post('/api/auth/login').send({email:'opening-wh@test.local',password:'Password12345!'})).body.token}`};
 const body=await opening();assert.equal((await settle(body.id)).body.state,'cancelled');assert.equal((await settle(body.id,other)).body.code,'REQUEST_CONFLICT');assert.equal((await settle(randomUUID(),wh)).status,403);
 // An opening cancellation does not claim or block a receipt identity in the other ledger.
 const cust=await opening();assert.equal((await send(cust)).status,201);
 assert.equal((await client.post('/api/sales/receipts').set(admin).send({id:body.id,customerId:cust.customerId,amount:1})).status,201);
});

test('guard created immediately before insertion lock prevents a delayed opening',async()=>{
 const body=await opening(),original=store.transaction.bind(store);
 store.transaction=fn=>{store.run('INSERT INTO cancelled_openings_v1(id,actor_id,created_at) VALUES (?,?,?)',body.id,'other-runtime',Date.now());original(fn);};
 try{const result=await send(body);assert.equal(result.status,409);assert.equal(result.body.code,'REQUEST_CANCELLED');}finally{store.transaction=original;}
 assert.equal(store.get('SELECT id FROM office_debts_v1 WHERE id=?',body.id),undefined);
});

test('guards outlive cleanup and reopening an existing database',()=>{
 const dir=mkdtempSync(join(tmpdir(),'opening-seal-')),path=join(dir,'test.sqlite'),id=randomUUID();
 try{let db=new Store(path);db.run('INSERT INTO cancelled_openings_v1(id,actor_id,created_at) VALUES(?,?,?)',id,'actor',1);db.cleanup(1);db.close();db=new Store(path);try{assert.ok(db.get('SELECT id FROM cancelled_openings_v1 WHERE id=?',id));}finally{db.close();}}finally{rmSync(dir,{recursive:true,force:true});}
});

test('a cancellation or an opening wins, never both',async()=>{
 for(let i=0;i<5;i++){
  const body=await opening();const [saved,settled]=await Promise.all([send(body),settle(body.id)]);assert.equal(settled.status,200);
  if(settled.body.state==='recorded'){assert.equal(saved.status,201);assert.equal(store.get('SELECT id FROM cancelled_openings_v1 WHERE id=?',body.id),undefined);}
  else{assert.equal(settled.body.state,'cancelled');assert.equal(saved.status,409);assert.equal(saved.body.code,'REQUEST_CANCELLED');assert.equal(store.get('SELECT id FROM office_debts_v1 WHERE id=?',body.id),undefined);}
 }
});
