import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';

const instance=createApp({dbPath:':memory:',production:false,adminEmail:'search@test.local',adminPassword:'SearchPass123!',loginRateLimit:{windowMs:60000,limit:5000},apiRateLimit:{windowMs:60000,limit:5000}});
const client=request(instance.app);
test.after(async()=>instance.close());
const login=await client.post('/api/auth/login').send({email:'search@test.local',password:'SearchPass123!'});
const admin={Authorization:`Bearer ${login.body.token}`};
async function post(path:string,body:object,auth=admin) { const r=await client.post(path).set(auth).send(body);assert.ok(r.status<300,`${path}: ${r.status} ${JSON.stringify(r.body)}`);return r.body; }
const warehouse=(await post('/api/warehouse/warehouses',{name:'مخزن البحث'})).warehouse.id;
const product=(await post('/api/warehouse/products',{name:'صنف البحث',category:'other',unit:'عبوة'})).product.id;
await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:product,toWarehouseId:warehouse,qty:100});
const customer=(await post('/api/customers',{name:'عميل الفاتورة القديمة',phone:'01012345678'})).customer.id;
const sales:string[]=[];
for(let i=0;i<55;i++){const id=randomUUID();sales.push(id);await post('/api/sales',{id,customerId:customer,warehouseId:warehouse,paid:0,lines:[{productId:product,qty:1,price:10}]});}

test('full invoice history search includes old invoices, Arabic numbers, and pagination',async()=>{
 const overview=await client.get('/api/sales/overview').set(admin);assert.equal(overview.body.latest.length,50);assert.ok(!overview.body.latest.some((x:any)=>x.id===sales[0]));
 const result=await client.get('/api/sales/invoices').query({q:'١'}).set(admin);assert.equal(result.status,200);assert.ok(result.body.invoices.some((x:any)=>x.id===sales[0] && x.invoiceNumber===1));
 const first=await client.get('/api/sales/invoices').query({q:'عميل الفاتورة القديمة'}).set(admin);assert.equal(first.body.invoices.length,30);assert.equal(first.body.hasMore,true);
 const second=await client.get('/api/sales/invoices').query({q:'01012345678',offset:30}).set(admin);assert.equal(second.body.invoices.length,25);assert.equal(second.body.hasMore,false);assert.ok(second.body.invoices.some((x:any)=>x.id===sales[0]));
 assert.equal((await client.get('/api/sales/invoices').query({q:'%'}).set(admin)).body.invoices.length,0);
 assert.equal((await client.get('/api/sales/invoices').query({offset:-1}).set(admin)).status,400);
 assert.equal((await client.get('/api/sales/invoices')).status,401);
 const edited=await client.patch(`/api/customers/${customer}`).set(admin).send({name:'اسم العميل الجديد',phone:'01099999999'});assert.equal(edited.status,200);
 const historical=await client.get('/api/sales/invoices').query({q:'عميل الفاتورة القديمة'}).set(admin);
 assert.ok(historical.body.invoices.length>0);assert.equal(historical.body.invoices[0].customerName,'اسم العميل الجديد');assert.equal(historical.body.invoices[0].originalCustomerName,'عميل الفاتورة القديمة');
 assert.ok((await client.get('/api/sales/invoices').query({q:'01012345678'}).set(admin)).body.invoices.length>0);
 const staff=await post('/api/staff',{name:'مسؤول مخازن بحث',email:'warehouse@search.local',password:'WarehousePass123!',accessScope:'warehouse'});
 const wh=await client.post('/api/auth/login').send({email:staff.user.email,password:'WarehousePass123!'});
 assert.equal((await client.get('/api/sales/invoices').set('Authorization',`Bearer ${wh.body.token}`)).status,403);
});

test('order search works across pages without giving engineers other users orders',async()=>{
 const createRep=async(name:string)=>{const email=`${randomUUID()}@search.local`;const user=(await post('/api/reps',{name,region:'القاهرة',email,password:'RepPassword123!'})).user;const l=await client.post('/api/auth/login').send({email,password:'RepPassword123!'});return {id:user.id,auth:{Authorization:`Bearer ${l.body.token}`}};};
 const a=await createRep('مهندس الأول'),b=await createRep('مهندس الثاني');
 const ca=(await post('/api/customers',{name:'عميل المهندس الاول',phone:'01111111111',repId:a.id})).customer.id;
 const cb=(await post('/api/customers',{name:'عميل المهندس الثاني',repId:b.id})).customer.id;
 const orderA=randomUUID(),orderB=randomUUID();
 await post('/api/orders',{id:orderA,customerId:ca,lines:[{productId:product,qty:1}],send:true},a.auth);
 await post('/api/orders',{id:orderB,customerId:cb,lines:[{productId:product,qty:1}],send:true},b.auth);
 for(let i=0;i<101;i++) await post('/api/orders',{id:randomUUID(),customerId:ca,lines:[{productId:product,qty:1}],send:true},a.auth);
 const first=await client.get('/api/orders').query({limit:100}).set(admin);assert.equal(first.body.hasMore,true);assert.ok(!first.body.orders.some((x:any)=>x.id===orderB));
 const older=await client.get('/api/orders').query({q:'عميل المهندس الثاني'}).set(admin);assert.equal(older.body.orders.length,1);assert.equal(older.body.orders[0].id,orderB);
 const byProduct=await client.get('/api/orders').query({q:'صنف البحث'}).set(admin);assert.equal(byProduct.body.orders.length,100);assert.equal(byProduct.body.hasMore,true);
 const byPhone=await client.get('/api/orders').query({q:'٠١١١١١١١١١١'}).set(admin);assert.equal(byPhone.body.orders.length,100);assert.ok(byPhone.body.orders.every((x:any)=>x.customerId===ca));
 const folded=await client.get('/api/orders').query({q:'مهندس الاول'}).set(admin);assert.equal(folded.body.orders.length,100);
 const other=await client.get('/api/orders').query({q:'عميل المهندس الثاني'}).set(a.auth);assert.deepEqual(other.body.orders,[]);
 const long=await client.get('/api/orders').query({q:'x'.repeat(121)}).set(admin);assert.equal(long.status,400);
});

test('stored Arabic and Persian digits and Arabic letter variants match in all customer searches without leaking ownership',async()=>{
 const repEmail=`${randomUUID()}@search.local`, otherEmail=`${randomUUID()}@search.local`;
 const rep=(await post('/api/reps',{name:'مهندس تطبيع',region:'القاهرة',email:repEmail,password:'RepPassword123!'})).user;
 const other=(await post('/api/reps',{name:'مهندس آخر',region:'القاهرة',email:otherEmail,password:'RepPassword123!'})).user;
 const repLogin=await client.post('/api/auth/login').send({email:repEmail,password:'RepPassword123!'});
 const otherLogin=await client.post('/api/auth/login').send({email:otherEmail,password:'RepPassword123!'});
 const repAuth={Authorization:`Bearer ${repLogin.body.token}`}, otherAuth={Authorization:`Bearer ${otherLogin.body.token}`};
 const c=(await post('/api/customers',{name:'أَحمد ۱۲',phone:'٠١٠١٢٣٤٥٦٧٨',district:'إيتاي',repId:rep.id})).customer;
 const sale=randomUUID(), order=randomUUID();
 await post('/api/sales',{id:sale,customerId:c.id,warehouseId:warehouse,paid:0,lines:[{productId:product,qty:1,price:10}]});
 await post('/api/orders',{id:order,customerId:c.id,recommendation:'سماد ٢٠',send:true},repAuth);
 for(const q of ['احمد 12','أَحمد ۱۲','01012345678','٠١٠١٢٣٤٥٦٧٨']){
  assert.ok((await client.get('/api/customers').query({q}).set(admin)).body.customers.some((v:any)=>v.id===c.id),`customers ${q}`);
  assert.ok((await client.get('/api/sales/customer-ranking').query({q}).set(admin)).body.customers.some((v:any)=>v.id===c.id),`ranking ${q}`);
  assert.ok((await client.get('/api/sales/invoices').query({q}).set(admin)).body.invoices.some((v:any)=>v.id===sale),`invoice ${q}`);
  assert.ok((await client.get('/api/orders').query({q}).set(admin)).body.orders.some((v:any)=>v.id===order),`order ${q}`);
  assert.deepEqual((await client.get('/api/customers').query({q}).set(otherAuth)).body.customers,[]);
  assert.deepEqual((await client.get('/api/orders').query({q}).set(otherAuth)).body.orders,[]);
 }
 assert.ok((await client.get('/api/orders').query({q:'سماد 20'}).set(admin)).body.orders.some((v:any)=>v.id===order));
 assert.ok((await client.get('/api/customers').query({q:'ايتاي'}).set(repAuth)).body.customers.some((v:any)=>v.id===c.id));
 assert.equal((await client.patch(`/api/customers/${c.id}`).set(admin).send({name:'عميل جديد',phone:'01999999999'})).status,200);
 const historical=await client.get('/api/sales/invoices').query({q:'01012345678'}).set(admin);
 assert.ok(historical.body.invoices.some((v:any)=>v.id===sale && v.originalCustomerPhone==='٠١٠١٢٣٤٥٦٧٨'));
 assert.deepEqual((await client.get('/api/customers').query({q:'%'}).set(admin)).body.customers,[]);
 assert.deepEqual((await client.get('/api/customers').query({q:'_'}).set(admin)).body.customers,[]);
 assert.ok(other.id);
});
