import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import request from 'supertest';
import {createApp} from '../src/app.js';

const instance=createApp({dbPath:':memory:',production:false,adminEmail:'overview@test.local',adminPassword:'AdminPassword123!',loginRateLimit:{windowMs:60000,limit:5000},loginAccountLimit:500});
const client=request(instance.app),store=instance.store;test.after(async()=>instance.close());
const auth={Authorization:`Bearer ${(await client.post('/api/auth/login').send({email:'overview@test.local',password:'AdminPassword123!'})).body.token}`};
async function post(path:string,body:object){const r=await client.post(path).set(auth).send(body);assert.equal(r.status,201,`${path}: ${JSON.stringify(r.body)}`);return r.body;}
async function get(path:string){const r=await client.get(path).set(auth);assert.equal(r.status,200,`${path}: ${JSON.stringify(r.body)}`);return r.body;}
const warehouse=(await post('/api/warehouse/warehouses',{name:'مخزن اختبار الحساب الإجمالي'})).warehouse;
const product=(await post('/api/warehouse/products',{name:'صنف اختبار الحساب الإجمالي',category:'other',unit:'عبوة'})).product;
await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:product.id,toWarehouseId:warehouse.id,qty:200});
async function sale(customerId:string,paid:number,qty=1){const id=randomUUID();await post('/api/sales',{id,customerId,warehouseId:warehouse.id,paid,lines:[{productId:product.id,qty,price:20}]});return id;}
const a=(await post('/api/customers',{name:'عميل مدين'})).customer;
await post('/api/sales/opening',{id:randomUUID(),customerId:a.id,amount:10});
const aSale=await sale(a.id,10);await post('/api/sales/receipts',{id:randomUUID(),customerId:a.id,amount:4});
const aDetail=await get(`/api/sales/corrections/sale/${aSale}`);
await post(`/api/sales/corrections/sale/${aSale}`,{id:randomUUID(),reason:'تصحيح قيمة ومبلغ',balancePiasters:aDetail.balancePiasters,revision:aDetail.revision,lines:[{lineId:aDetail.lines[0].id,correctedMilli:500,returnedMilli:0,stockKind:null}],cash:{kind:'refund',amountPiasters:500}});
const b=(await post('/api/customers',{name:'عميل دائن'})).customer;
const bSale=await sale(b.id,0);const bReceipt=randomUUID();await post('/api/sales/receipts',{id:bReceipt,customerId:b.id,amount:20});
const bDetail=await get(`/api/sales/corrections/sale/${bSale}`);
await post(`/api/sales/corrections/sale/${bSale}`,{id:randomUUID(),reason:'تصحيح قيمة البيع',balancePiasters:bDetail.balancePiasters,revision:bDetail.revision,lines:[{lineId:bDetail.lines[0].id,correctedMilli:500,returnedMilli:0,stockKind:null}],cash:null});
const receiptDetail=await get(`/api/sales/corrections/receipt/${bReceipt}`);
await post(`/api/sales/corrections/receipt/${bReceipt}`,{id:randomUUID(),reason:'تصحيح مبلغ الدفعة',balancePiasters:receiptDetail.balancePiasters,revision:receiptDetail.revision,lines:[],cash:{kind:'refund',amountPiasters:200}});
const c=(await post('/api/customers',{name:'عميل له عدة فواتير'})).customer;
const cSale1=await sale(c.id,0,2),cSale2=await sale(c.id,10,3);await post('/api/sales/receipts',{id:randomUUID(),customerId:c.id,amount:11});
for(const [saleId,qty] of [[cSale1,500],[cSale2,1000]] as const){const detail=await get(`/api/sales/corrections/sale/${saleId}`);await post(`/api/sales/corrections/sale/${saleId}`,{id:randomUUID(),reason:'تصحيح مستقل لسطر البيع',balancePiasters:detail.balancePiasters,revision:detail.revision,lines:[{lineId:detail.lines[0].id,correctedMilli:qty,returnedMilli:0,stockKind:null}],cash:null});}
const cReceipt=randomUUID();await post('/api/sales/receipts',{id:cReceipt,customerId:c.id,amount:5});const cReceiptDetail=await get(`/api/sales/corrections/receipt/${cReceipt}`);
await post(`/api/sales/corrections/receipt/${cReceipt}`,{id:randomUUID(),reason:'تصحيح دفعة لاحقة',balancePiasters:cReceiptDetail.balancePiasters,revision:cReceiptDetail.revision,lines:[],cash:{kind:'error',amountPiasters:300}});
const inactive=(await post('/api/customers',{name:'عميل موقوف ومدين'})).customer;
await post('/api/sales/opening',{id:randomUUID(),customerId:inactive.id,amount:7});
const disabled=await client.patch(`/api/customers/${inactive.id}`).set(auth).send({active:false});assert.equal(disabled.status,200,JSON.stringify(disabled.body));
for(let i=0;i<30;i++)await post('/api/customers',{name:`عميل بدون حركة ${i}`});

test('overview balances equal independent customer statements for debt, credit, corrections and inactive customers',async()=>{
 const overview=await get('/api/sales/overview');
 const byId=new Map<string,number>([...overview.debtors.map((r:{id:string;due:number})=>[r.id,r.due] as [string,number]),...overview.creditors.map((r:{id:string;credit:number})=>[r.id,-r.credit] as [string,number])]);
 for(const customer of store.all('SELECT id FROM customers')){const statement=await get(`/api/sales/statement/${customer.id}`);assert.equal(byId.get(String(customer.id))??0,statement.balance,`customer ${customer.id}`);}
 assert.equal(byId.get(a.id),11);assert.equal(byId.get(b.id),-8);assert.equal(byId.get(c.id),47);assert.equal(byId.get(inactive.id),7);
 assert.equal(overview.due,65);assert.equal(overview.credit,8);
});

test('overview does not calculate balances through one query per customer',async()=>{
 const original=store.get.bind(store);let count=0;
 store.get=(sql,...params)=>{if(sql.includes('SELECT SUM(amount_piasters) FROM office_debts_v1 WHERE customer_id=?'))count++;return original(sql,...params);};
 try{await get('/api/sales/overview');assert.equal(count,0,'overview must use a grouped calculation, not the per-customer balance query');}finally{store.get=original;}
});
