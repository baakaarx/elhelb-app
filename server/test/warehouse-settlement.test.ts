import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import request from 'supertest';
import {Store} from '../src/db.js';
import {createApp} from '../src/app.js';

const instance=createApp({dbPath:':memory:',production:false,adminEmail:'warehouse-guard@test.local',adminPassword:'Password12345!',loginRateLimit:{windowMs:60000,limit:5000},loginAccountLimit:500});
const client=request(instance.app),store=instance.store;test.after(async()=>instance.close());
const token=(await client.post('/api/auth/login').send({email:'warehouse-guard@test.local',password:'Password12345!'})).body.token;
const admin={Authorization:`Bearer ${token}`};
async function post(path:string,body:object){const r=await client.post(path).set(admin).send(body);assert.equal(r.status,201,JSON.stringify(r.body));return r.body;}
const warehouse=(await post('/api/warehouse/warehouses',{name:'مخزن حاجز الحركات'})).warehouse.id;
const product=(await post('/api/warehouse/products',{name:'صنف حاجز الحركات',category:'other',unit:'عبوة'})).product.id;
await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:product,toWarehouseId:warehouse,qty:10});
const make=(type:'movement'|'item')=>type==='movement'?{path:'/api/warehouse/movements',body:{id:randomUUID(),kind:'in',productId:product,toWarehouseId:warehouse,qty:2}}:{path:'/api/warehouse/stock-items',body:{id:randomUUID(),warehouseId:warehouse,product:{name:`صنف ${randomUUID()}`,category:'other',unit:'عبوة'},qty:2}};
const settle=(id:string,auth:Record<string,string>=admin)=>client.post('/api/warehouse/settle-rejection').set(auth).send({id});
const send=(path:string,body:object)=>client.post(path).set(admin).send(body);
const stock=()=>Number(store.get('SELECT milli_qty FROM warehouse_stock WHERE warehouse_id=? AND product_id=?',warehouse,product)?.milli_qty);

test('fences both movements and creation of a new stock item',async()=>{
 for(const type of ['movement','item'] as const){const {path,body}=make(type),before=stock();const r=await settle(body.id);assert.deepEqual(r.body,{ok:true,state:'cancelled',requestId:body.id});assert.deepEqual((await settle(body.id)).body,r.body);
  const late=await Promise.all(Array.from({length:4},()=>send(path,body)));assert.ok(late.every(r=>r.status===409&&r.body.code==='REQUEST_CANCELLED'));assert.equal(stock(),before);assert.equal(store.get('SELECT id FROM inventory_movements WHERE id=?',body.id),undefined);assert.equal(store.get('SELECT id FROM warehouse_item_requests_v1 WHERE id=?',body.id),undefined);
  assert.equal((await send(path,{...body,id:randomUUID()})).status,201);
 }
});
test('recorded identities remain pending until exact replay; settlement does not assert a match',async()=>{
 for(const type of ['movement','item'] as const){const {path,body}=make(type);assert.equal((await send(path,body)).status,201);assert.deepEqual((await settle(body.id)).body,{ok:true,state:'recorded',requestId:body.id});assert.equal((await send(path,body)).body.duplicate,true);assert.equal((await send(path,{...body,qty:3})).body.code,'REQUEST_CONFLICT');assert.equal(store.get('SELECT id FROM cancelled_warehouse_requests_v1 WHERE id=?',body.id),undefined);}
});
test('permissions, ownership and atomic audit failure',async()=>{
 assert.equal((await client.post('/api/warehouse/settle-rejection').send({id:randomUUID()})).status,401);assert.equal((await settle('bad')).status,400);
 await post('/api/reps',{name:'مهندس اختبار',email:'warehouse-guard-rep@test.local',password:'RepPassword123!',region:'الإسكندرية'});
 const repToken=(await client.post('/api/auth/login').send({email:'warehouse-guard-rep@test.local',password:'RepPassword123!'})).body.token;
 assert.equal((await settle(randomUUID(),{'X-Mandoub-Token':repToken,'X-Mandoub-Client':'rep'})).status,403);
 await post('/api/staff',{name:'مسؤول مخزن',email:'warehouse-guard-wh@test.local',password:'Password12345!',accessScope:'warehouse'});
 const wh={Authorization:`Bearer ${(await client.post('/api/auth/login').send({email:'warehouse-guard-wh@test.local',password:'Password12345!'})).body.token}`};assert.equal((await settle(randomUUID(),wh)).body.state,'cancelled');
 await post('/api/staff',{name:'مسؤول آخر',email:'warehouse-guard-other@test.local',password:'Password12345!',accessScope:'full'});const other={Authorization:`Bearer ${(await client.post('/api/auth/login').send({email:'warehouse-guard-other@test.local',password:'Password12345!'})).body.token}`};
 const id=randomUUID();assert.equal((await settle(id)).body.state,'cancelled');assert.equal((await settle(id,other)).body.code,'REQUEST_CONFLICT');
 for(const trigger of ["CREATE TRIGGER fail_wh_guard BEFORE INSERT ON cancelled_warehouse_requests_v1 BEGIN SELECT RAISE(ABORT,'guard failure'); END","CREATE TRIGGER fail_wh_guard BEFORE INSERT ON audit_log WHEN NEW.action='warehouse.request_cancelled' BEGIN SELECT RAISE(ABORT,'audit failure'); END"]){const {path,body}=make('item');store.db.exec(trigger);try{assert.equal((await settle(body.id)).status,500);}finally{store.db.exec('DROP TRIGGER fail_wh_guard');}assert.equal(store.get('SELECT id FROM cancelled_warehouse_requests_v1 WHERE id=?',body.id),undefined);assert.equal((await send(path,body)).status,201);}
});
test('fence is checked inside write lock for each request type',async()=>{
 for(const type of ['movement','item'] as const){const {path,body}=make(type),before=stock(),original=store.transaction.bind(store);store.transaction=fn=>{store.run('INSERT INTO cancelled_warehouse_requests_v1(id,actor_id,created_at) VALUES(?,?,?)',body.id,'other',Date.now());original(fn);};try{const r=await send(path,body);assert.equal(r.status,409);assert.equal(r.body.code,'REQUEST_CANCELLED');}finally{store.transaction=original;}assert.equal(stock(),before);assert.equal(store.get('SELECT id FROM inventory_movements WHERE id=?',body.id),undefined);}
});
test('fence survives cleanup and reopening',()=>{const dir=mkdtempSync(join(tmpdir(),'wh-guard-')),path=join(dir,'db.sqlite'),id=randomUUID();try{let db=new Store(path);db.run('INSERT INTO cancelled_warehouse_requests_v1(id,actor_id,created_at) VALUES(?,?,?)',id,'actor',1);db.cleanup(1);db.close();db=new Store(path);try{assert.ok(db.get('SELECT id FROM cancelled_warehouse_requests_v1 WHERE id=?',id));}finally{db.close();}}finally{rmSync(dir,{recursive:true,force:true});}});
test('settlement and request cannot both win',async()=>{for(const type of ['movement','item'] as const)for(let i=0;i<3;i++){const {path,body}=make(type);const [saved,settled]=await Promise.all([send(path,body),settle(body.id)]);assert.equal(settled.status,200);if(settled.body.state==='recorded'){assert.equal(saved.status,201);assert.equal(store.get('SELECT id FROM cancelled_warehouse_requests_v1 WHERE id=?',body.id),undefined);}else{assert.equal(settled.body.state,'cancelled');assert.equal(saved.body.code,'REQUEST_CANCELLED');assert.equal(store.get('SELECT id FROM inventory_movements WHERE id=?',body.id),undefined);}}});
