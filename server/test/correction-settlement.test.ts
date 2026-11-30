import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import request from 'supertest';
import {Store} from '../src/db.js';
import {createApp} from '../src/app.js';
const instance=createApp({dbPath:':memory:',production:false,adminEmail:'correction-guard@test.local',adminPassword:'Password12345!',loginRateLimit:{windowMs:60000,limit:5000},loginAccountLimit:500});
const client=request(instance.app),store=instance.store;test.after(async()=>instance.close());
const token=(await client.post('/api/auth/login').send({email:'correction-guard@test.local',password:'Password12345!'})).body.token;
const admin={Authorization:`Bearer ${token}`};
async function post(path:string,body:object){const r=await client.post(path).set(admin).send(body);assert.equal(r.status,201,`${path}: ${JSON.stringify(r.body)}`);return r.body;}
const warehouse=(await post('/api/warehouse/warehouses',{name:'مخزن حماية التصحيح'})).warehouse.id;
const product=(await post('/api/warehouse/products',{name:'صنف حماية التصحيح',category:'other',unit:'عبوة'})).product.id;
await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:product,toWarehouseId:warehouse,qty:200});
async function fixture(type:'sale'|'receipt'){
 const customer=(await post('/api/customers',{name:`عميل حماية التصحيح ${randomUUID()}`})).customer.id;
 const sale=randomUUID();await post('/api/sales',{id:sale,customerId:customer,warehouseId:warehouse,paid:30,lines:[{productId:product,qty:2,price:50}]});
 const receipt=randomUUID();await post('/api/sales/receipts',{id:receipt,customerId:customer,amount:20});
 const target=type==='sale'?sale:receipt,path=`/api/sales/corrections/${type}/${target}`;
 const detail=(await client.get(path).set(admin)).body;
 const body={id:randomUUID(),reason:'تصحيح موثق للتجربة',balancePiasters:detail.balancePiasters,revision:detail.revision,
  lines:type==='sale'?[{lineId:detail.lines[0].id,correctedMilli:500,returnedMilli:500,damagedMilli:250,stockKind:'returned'}]:[],
  cash:type==='receipt'?{kind:'refund',amountPiasters:500}:null};
 return {customer,path,body};
}
const settle=(id:string,auth=admin)=>client.post('/api/sales/corrections/settle-rejection').set(auth).send({id});
const send=(path:string,body:object)=>client.post(path).set(admin).send(body);
const stock=()=>Number(store.get('SELECT milli_qty FROM warehouse_stock WHERE warehouse_id=? AND product_id=?',warehouse,product)?.milli_qty);

test('fenced sale and receipt corrections reject late requests and allow fresh IDs',async()=>{
 for(const type of ['sale','receipt'] as const){
  const {path,body}=await fixture(type),before=stock(),r=await settle(body.id);assert.equal(r.status,200);assert.deepEqual(r.body,{ok:true,state:'cancelled',requestId:body.id});assert.deepEqual((await settle(body.id)).body,r.body);
  const late=await Promise.all(Array.from({length:5},()=>send(path,body)));assert.ok(late.every(x=>x.status===409&&x.body.code==='REQUEST_CANCELLED'));assert.equal(stock(),before);assert.equal(store.get('SELECT id FROM office_corrections_v1 WHERE id=?',body.id),undefined);
  const fresh=await send(path,{...body,id:randomUUID()});assert.equal(fresh.status,201,JSON.stringify(fresh.body));if(type==='sale')assert.equal(stock(),before+250);
 }
});

test('recorded correction remains confirmable and settlement does not claim matching data',async()=>{
 for(const type of ['sale','receipt'] as const){const {path,body}=await fixture(type);assert.equal((await send(path,body)).status,201);assert.deepEqual((await settle(body.id)).body,{ok:true,state:'recorded',requestId:body.id});assert.equal((await send(path,body)).body.duplicate,true);assert.equal((await send(path,{...body,reason:'مختلف تمامًا'})).body.code,'REQUEST_CONFLICT');assert.equal(store.get('SELECT id FROM cancelled_corrections_v1 WHERE id=?',body.id),undefined);}
});

test('settlement permissions, guard ownership, and atomic guard/audit rollback',async()=>{
 assert.equal((await client.post('/api/sales/corrections/settle-rejection').send({id:randomUUID()})).status,401);assert.equal((await settle('bad')).status,400);
 await post('/api/staff',{name:'مسؤول آخر',email:'correction-other@test.local',password:'Password12345!',accessScope:'full'});const other={Authorization:`Bearer ${(await client.post('/api/auth/login').send({email:'correction-other@test.local',password:'Password12345!'})).body.token}`};
 await post('/api/staff',{name:'مسؤول مخزن',email:'correction-wh@test.local',password:'Password12345!',accessScope:'warehouse'});const wh={Authorization:`Bearer ${(await client.post('/api/auth/login').send({email:'correction-wh@test.local',password:'Password12345!'})).body.token}`};
 const owned=await fixture('sale');assert.equal((await settle(owned.body.id)).body.state,'cancelled');assert.equal((await settle(owned.body.id,other)).body.code,'REQUEST_CONFLICT');assert.equal((await settle(randomUUID(),wh)).status,403);
 for(const sql of ["CREATE TRIGGER fail_correction_guard BEFORE INSERT ON cancelled_corrections_v1 BEGIN SELECT RAISE(ABORT,'guard failure'); END","CREATE TRIGGER fail_correction_guard BEFORE INSERT ON audit_log WHEN NEW.action='sales.correction_cancelled' BEGIN SELECT RAISE(ABORT,'audit failure'); END"]){
  const {path,body}=await fixture('sale');store.db.exec(sql);try{assert.equal((await settle(body.id)).status,500);}finally{store.db.exec('DROP TRIGGER fail_correction_guard');}
  assert.equal(store.get('SELECT id FROM cancelled_corrections_v1 WHERE id=?',body.id),undefined);assert.equal((await send(path,body)).status,201);
 }
});

test('guard committed before the correction write lock blocks financial and stock changes',async()=>{
 const {path,body}=await fixture('sale'),before=stock(),original=store.transaction.bind(store);
 store.transaction=fn=>{store.run('INSERT INTO cancelled_corrections_v1(id,actor_id,created_at) VALUES(?,?,?)',body.id,'other-runtime',Date.now());original(fn);};
 try{const result=await send(path,body);assert.equal(result.status,409);assert.equal(result.body.code,'REQUEST_CANCELLED');}finally{store.transaction=original;}
 assert.equal(stock(),before);assert.equal(store.get('SELECT id FROM office_corrections_v1 WHERE id=?',body.id),undefined);
});

test('guard survives cleanup and reopening',()=>{
 const dir=mkdtempSync(join(tmpdir(),'correction-seal-')),path=join(dir,'test.sqlite'),id=randomUUID();
 try{let db=new Store(path);db.run('INSERT INTO cancelled_corrections_v1(id,actor_id,created_at) VALUES(?,?,?)',id,'actor',1);db.cleanup(1);db.close();db=new Store(path);try{assert.ok(db.get('SELECT id FROM cancelled_corrections_v1 WHERE id=?',id));}finally{db.close();}}finally{rmSync(dir,{recursive:true,force:true});}
});

test('one correction or cancellation wins under the same lock, never both',async()=>{
 for(const type of ['sale','receipt'] as const)for(let i=0;i<3;i++){
  const {path,body}=await fixture(type),[saved,settled]=await Promise.all([send(path,body),settle(body.id)]);assert.equal(settled.status,200);
  if(settled.body.state==='recorded'){assert.equal(saved.status,201);assert.equal(store.get('SELECT id FROM cancelled_corrections_v1 WHERE id=?',body.id),undefined);}
  else{assert.equal(settled.body.state,'cancelled');assert.equal(saved.status,409);assert.equal(saved.body.code,'REQUEST_CANCELLED');assert.equal(store.get('SELECT id FROM office_corrections_v1 WHERE id=?',body.id),undefined);}
 }
});
