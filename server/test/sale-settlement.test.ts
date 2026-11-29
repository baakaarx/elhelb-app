import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import request from 'supertest';
import {Store} from '../src/db.js';
import {createApp} from '../src/app.js';

const instance=createApp({dbPath:':memory:',production:false,adminEmail:'sale-settlement@test.local',adminPassword:'Password12345!',loginRateLimit:{windowMs:60000,limit:5000},loginAccountLimit:500});
const client=request(instance.app),store=instance.store;
test.after(async()=>instance.close());
const token=(await client.post('/api/auth/login').send({email:'sale-settlement@test.local',password:'Password12345!'})).body.token;
const admin={Authorization:`Bearer ${token}`};
async function post(path:string,body:object){const r=await client.post(path).set(admin).send(body);assert.equal(r.status,201,JSON.stringify(r.body));return r.body;}
const customer=(await post('/api/customers',{name:'عميل حماية الفاتورة'})).customer.id;
const warehouse=(await post('/api/warehouse/warehouses',{name:'مخزن حماية الفاتورة'})).warehouse.id;
const product=(await post('/api/warehouse/products',{name:'صنف حماية الفاتورة',category:'other',unit:'عبوة'})).product.id;
await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:product,toWarehouseId:warehouse,qty:100});
const sale=()=>({id:randomUUID(),customerId:customer,warehouseId:warehouse,paid:0,lines:[{productId:product,qty:1,price:10}]});
const settle=(id:string,auth=admin)=>client.post('/api/sales/settle-rejection').set(auth).send({id});
const send=(body:object)=>client.post('/api/sales').set(admin).send(body);
const stock=()=>Number(store.get('SELECT milli_qty FROM warehouse_stock WHERE warehouse_id=? AND product_id=?',warehouse,product)?.milli_qty);

test('fence rejects delayed invoices under the transaction, but a fresh id still works',async()=>{
 const body=sale(),before=stock(),r=await settle(body.id);assert.equal(r.status,200);assert.deepEqual(r.body,{ok:true,state:'cancelled',requestId:body.id});assert.deepEqual((await settle(body.id)).body,r.body);
 const late=await Promise.all(Array.from({length:5},()=>send(body)));assert.ok(late.every(x=>x.status===409&&x.body.code==='REQUEST_CANCELLED'));assert.equal(stock(),before);
 assert.equal(store.get('SELECT id FROM office_sales_v1 WHERE id=?',body.id),undefined);assert.equal((await send({...body,id:randomUUID()})).status,201);assert.equal(stock(),before-1000);
});

test('recorded invoice is never fenced or claimed to match',async()=>{
 const body=sale();assert.equal((await send(body)).status,201);assert.deepEqual((await settle(body.id)).body,{ok:true,state:'recorded',requestId:body.id});
 assert.equal((await send(body)).body.duplicate,true);assert.equal((await send({...body,paid:1})).body.code,'REQUEST_CONFLICT');assert.equal(store.get('SELECT id FROM cancelled_sales_v1 WHERE id=?',body.id),undefined);
});

test('settlement enforces sales access, account ownership and rolls back guard and audit failures',async()=>{
 assert.equal((await client.post('/api/sales/settle-rejection').send({id:randomUUID()})).status,401);assert.equal((await settle('bad')).status,400);
 const other=await post('/api/staff',{name:'مسؤول آخر',email:'sale-other@test.local',password:'Password12345!',accessScope:'full'});
 assert.ok(other.user.id);const otherAuth={Authorization:`Bearer ${(await client.post('/api/auth/login').send({email:'sale-other@test.local',password:'Password12345!'})).body.token}`};
 const warehouseUser=await post('/api/staff',{name:'مسؤول مخزن',email:'sale-warehouse@test.local',password:'Password12345!',accessScope:'warehouse'});assert.ok(warehouseUser.user.id);
 const wh={Authorization:`Bearer ${(await client.post('/api/auth/login').send({email:'sale-warehouse@test.local',password:'Password12345!'})).body.token}`};
 const owned=sale();assert.equal((await settle(owned.id)).body.state,'cancelled');assert.equal((await settle(owned.id,otherAuth)).body.code,'REQUEST_CONFLICT');assert.equal((await settle(randomUUID(),wh)).status,403);
 for(const sql of ["CREATE TRIGGER fail_sale_guard BEFORE INSERT ON cancelled_sales_v1 BEGIN SELECT RAISE(ABORT,'guard failure'); END","CREATE TRIGGER fail_sale_guard BEFORE INSERT ON audit_log WHEN NEW.action='sales.sale_cancelled' BEGIN SELECT RAISE(ABORT,'audit failure'); END"]){
  const body=sale();store.db.exec(sql);try{assert.equal((await settle(body.id)).status,500);}finally{store.db.exec('DROP TRIGGER fail_sale_guard');}
  assert.equal(store.get('SELECT id FROM cancelled_sales_v1 WHERE id=?',body.id),undefined);assert.equal((await send(body)).status,201);
 }
});

test('a guard appearing just before invoice transaction blocks stock changes',async()=>{
 const body=sale(),before=stock(),original=store.transaction.bind(store);
 store.transaction=fn=>{store.run('INSERT INTO cancelled_sales_v1(id,actor_id,created_at) VALUES(?,?,?)',body.id,'other-runtime',Date.now());original(fn);};
 try{const result=await send(body);assert.equal(result.status,409);assert.equal(result.body.code,'REQUEST_CANCELLED');}finally{store.transaction=original;}
 assert.equal(stock(),before);assert.equal(store.get('SELECT id FROM office_sales_v1 WHERE id=?',body.id),undefined);
});

test('a delayed invoice for an order leaves the order and stock unchanged until a new request is confirmed',async()=>{
 const email='sale-order@test.local',password='Password12345!';const rep=await post('/api/reps',{name:'مهندس حماية فاتورة',email,password,region:'القاهرة'});
 const cust=(await post('/api/customers',{name:'عميل طلبية حماية الفاتورة',repId:rep.user.id})).customer.id;
 const repAuth={Authorization:`Bearer ${(await client.post('/api/auth/login').send({email,password})).body.token}`};
 const orderId=randomUUID(),order=await client.post('/api/orders').set(repAuth).send({id:orderId,customerId:cust,lines:[{productId:product,qty:1}],send:true});assert.equal(order.status,201,JSON.stringify(order.body));
 const body={id:randomUUID(),orderId,customerId:cust,warehouseId:warehouse,paid:0,lines:[{productId:product,qty:1,price:10}]},before=stock();
 assert.equal((await settle(body.id)).body.state,'cancelled');const late=await send(body);assert.equal(late.status,409);assert.equal(late.body.code,'REQUEST_CANCELLED');assert.equal(stock(),before);
 assert.equal(store.get('SELECT id FROM office_sales_v1 WHERE order_id=?',orderId),undefined);assert.equal(store.get('SELECT status FROM orders WHERE id=?',orderId)?.status,'sent');
 const fresh=await send({...body,id:randomUUID()});assert.equal(fresh.status,201,JSON.stringify(fresh.body));assert.equal(stock(),before-1000);
});

test('guard survives retention and database reopening',()=>{
 const dir=mkdtempSync(join(tmpdir(),'sale-seal-')),path=join(dir,'test.sqlite'),id=randomUUID();
 try{let db=new Store(path);db.run('INSERT INTO cancelled_sales_v1(id,actor_id,created_at) VALUES(?,?,?)',id,'actor',1);db.cleanup(1);db.close();db=new Store(path);try{assert.ok(db.get('SELECT id FROM cancelled_sales_v1 WHERE id=?',id));}finally{db.close();}}finally{rmSync(dir,{recursive:true,force:true});}
});

test('a cancellation or an invoice wins, never both',async()=>{
 for(let i=0;i<5;i++){
  const body=sale(),[saved,settled]=await Promise.all([send(body),settle(body.id)]);assert.equal(settled.status,200);
  if(settled.body.state==='recorded'){assert.equal(saved.status,201);assert.equal(store.get('SELECT id FROM cancelled_sales_v1 WHERE id=?',body.id),undefined);}
  else{assert.equal(settled.body.state,'cancelled');assert.equal(saved.status,409);assert.equal(saved.body.code,'REQUEST_CANCELLED');assert.equal(store.get('SELECT id FROM office_sales_v1 WHERE id=?',body.id),undefined);}
 }
});
