import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {inflateRawSync} from 'node:zlib';
import request from 'supertest';
import {getDocument} from 'pdfjs-dist/legacy/build/pdf.mjs';
import {createApp} from '../src/app.js';
import {dayBounds} from '../src/geo.js';

const instance=createApp({dbPath:':memory:',production:false,timezone:'Africa/Cairo',adminEmail:'export-sales@test.local',adminPassword:'AdminPassword123!',loginAccountLimit:500,loginRateLimit:{windowMs:60000,limit:5000}});
const client=request(instance.app);test.after(async()=>instance.close());
const auth={Authorization:`Bearer ${(await client.post('/api/auth/login').send({email:'export-sales@test.local',password:'AdminPassword123!'})).body.token}`};
const post=async(path:string,body:object)=>{const r=await client.post(path).set(auth).send(body);assert.ok(r.status<300,`${path}: ${r.status} ${JSON.stringify(r.body)}`);return r.body;};
const repA=(await post('/api/reps',{name:'مهندس ALPHA',email:'a@export-sales.test',password:'Password12345!',region:'طنطا'})).user;
const repB=(await post('/api/reps',{name:'مهندس BETA',email:'b@export-sales.test',password:'Password12345!',region:'طنطا'})).user;
const customerA=(await post('/api/customers',{name:'عميل FARM-A'})).customer;
const customerB=(await post('/api/customers',{name:'عميل FARM-B'})).customer;
const warehouse=(await post('/api/warehouse/warehouses',{name:'مخزن التقرير'})).warehouse;
const productA=(await post('/api/warehouse/products',{name:'سماد PACK-A',category:'other',unit:'شيكارة',unitSize:'50 كجم'})).product;
const productB=(await post('/api/warehouse/products',{name:'مبيد PACK-B',category:'other',unit:'لتر'})).product;
for(const p of [productA,productB])await post('/api/warehouse/movements',{id:randomUUID(),kind:'opening',productId:p.id,toWarehouseId:warehouse.id,qty:100});
const saleA=randomUUID(),saleB=randomUUID(),saleC=randomUUID(),withoutRep=randomUUID();
await post('/api/sales',{id:saleA,customerId:customerA.id,warehouseId:warehouse.id,repId:repA.id,paid:0,lines:[{productId:productA.id,qty:2,price:100},{productId:productB.id,qty:1,price:50}]});
await post('/api/sales',{id:saleB,customerId:customerB.id,warehouseId:warehouse.id,repId:repB.id,paid:0,lines:[{productId:productA.id,qty:3,price:100}]});
await post('/api/sales',{id:saleC,customerId:customerA.id,warehouseId:warehouse.id,repId:repA.id,paid:0,lines:[{productId:productA.id,qty:1,price:100}]});
await post('/api/sales',{id:withoutRep,customerId:customerA.id,warehouseId:warehouse.id,repId:null,paid:0,lines:[{productId:productB.id,qty:1,price:20}]});
const detail=(await client.get(`/api/sales/corrections/sale/${saleA}`).set(auth)).body;
await post(`/api/sales/corrections/sale/${saleA}`,{id:randomUUID(),reason:'تصحيح كمية للتقرير',balancePiasters:detail.balancePiasters,revision:detail.revision,lines:[{lineId:detail.lines.find((x:any)=>x.name===productA.name).id,correctedMilli:500,returnedMilli:0,stockKind:null}],cash:null});
for(const id of [saleA,saleB,withoutRep])instance.store.run('UPDATE office_sales_v1 SET created_at=? WHERE id=?',dayBounds('2025-01-05','Africa/Cairo').start,id);
instance.store.run('UPDATE office_sales_v1 SET created_at=? WHERE id=?',dayBounds('2025-02-05','Africa/Cairo').start,saleC);
instance.store.run('UPDATE users SET active=0 WHERE id=?',repB.id);
const url=(period:string,ext='')=>`/api/sales/period-report${ext}?period=${period}`;
/*
 * The workbook is three sheets now — summary, engineers, items — so the text asserted below is
 * spread across all of them. Joining every worksheet keeps these assertions about the information
 * the file carries, and the sheet-by-sheet layout is covered in xlsx-multi-sheet.test.ts.
 */
function sheet(buffer:Buffer){let off=0;const parts:string[]=[];while(off<buffer.length-4&&buffer.readUInt32LE(off)===0x04034b50){const method=buffer.readUInt16LE(off+8),size=buffer.readUInt32LE(off+18),nl=buffer.readUInt16LE(off+26),extra=buffer.readUInt16LE(off+28),name=buffer.subarray(off+30,off+30+nl).toString(),start=off+30+nl+extra;if(name.startsWith('xl/worksheets/sheet'))parts.push((method===8?inflateRawSync(buffer.subarray(start,start+size)):buffer.subarray(start,start+size)).toString());off=start+size;}if(!parts.length)throw Error('missing sheet');return parts.join('\n');}

test('monthly and annual sales reports use net confirmed invoices and preserve units, periods and inactive engineer ranking',async()=>{
 const jan=await client.get(url('2025-01')).set(auth);assert.equal(jan.status,200,JSON.stringify(jan.body));
 assert.equal(jan.body.total,520);assert.equal(jan.body.unassignedTotal,20);assert.equal(jan.body.reps[0].name,'مهندس BETA (مفصول)');assert.equal(jan.body.reps[0].amount,300);assert.equal(jan.body.reps[1].amount,200);
 assert.equal(jan.body.items.find((x:any)=>x.customerId===customerA.id&&x.productId===productA.id).qty,1.5);
 assert.equal(jan.body.items.find((x:any)=>x.customerId===customerA.id&&x.productId===productB.id).unit,'لتر');
 assert.ok(jan.body.items.every((x:any)=>x.month==='2025-01'));
 const year=await client.get(url('2025')).set(auth);assert.equal(year.status,200);assert.equal(year.body.total,620);assert.ok(year.body.items.some((x:any)=>x.month==='2025-02'&&x.customerId===customerA.id));
 assert.equal(year.body.reps[0].amount,300);assert.equal(year.body.reps[1].amount,300);
 assert.equal((await client.get(url('2025-13')).set(auth)).status,400);assert.equal((await client.get(url('invalid')).set(auth)).status,400);assert.equal((await client.get(url('2025'))).status,401);
});

test('downloaded xlsx and PDF contain the same customer, product and inactive engineer information',async()=>{
 const excel=await client.get(url('2025','.xlsx')).set(auth).buffer(true).parse((response,done)=>{const chunks:Buffer[]=[];response.on('data',(chunk:Buffer)=>chunks.push(chunk));response.on('end',()=>done(null,Buffer.concat(chunks)));});assert.equal(excel.status,200);assert.match(excel.headers['content-type'],/spreadsheetml/);assert.match(excel.headers['cache-control'],/no-store/);
 const xml=sheet(excel.body);for(const text of ['FARM-A','FARM-B','PACK-A','PACK-B','BETA','مفصول','2025-01','2025-02'])assert.ok(xml.includes(text),`missing ${text}`);assert.match(xml,/<v>1\.5<\/v>/);
 const pdf=await client.get(url('2025','.pdf')).set(auth);assert.equal(pdf.status,200);assert.match(pdf.headers['content-type'],/application\/pdf/);assert.equal(pdf.body.subarray(0,5).toString(),'%PDF-');
 const doc=await getDocument({data:new Uint8Array(pdf.body),useSystemFonts:true}).promise;let text='';for(let i=1;i<=doc.numPages;i++){const page=await doc.getPage(i),c=await page.getTextContent();text+=c.items.filter((x):x is Extract<(typeof c.items)[number],{str:string}>=>'str' in x).map(x=>x.str).join(' ');}
 for(const expected of ['FARM-A','FARM-B','PACK-A','PACK-B','BETA','مفصول'])assert.ok(text.replace(/\s/g,'').includes(expected),`missing ${expected}: ${text}`);
});

test('permissions, timezone edges and historical attribution never silently transfer sales',async()=>{
 const repToken=(await post('/api/auth/login',{email:'a@export-sales.test',password:'Password12345!'})).token;
 const staff=(await post('/api/staff',{name:'مخزن',email:'store@export-sales.test',password:'Password12345!',accessScope:'warehouse'})).user;assert.ok(staff.id);
 const staffToken=(await post('/api/auth/login',{email:'store@export-sales.test',password:'Password12345!'})).token;
 for(const extension of ['','.xlsx','.pdf']){
  assert.equal((await client.get(url('2025',extension)).set('Authorization',`Bearer ${repToken}`)).status,403);
  assert.equal((await client.get(url('2025',extension)).set('Authorization',`Bearer ${staffToken}`)).status,403);
 }
 // Explicit "none" remains unassigned even if the order or customer's current owner is changed.
 const orderId=randomUUID(),now=Date.now();
 instance.store.run("INSERT INTO orders(id,user_id,customer_id,status,created_at,updated_at) VALUES(?,?,?,'sent',?,?)",orderId,repA.id,customerA.id,now,now);
 instance.store.run('UPDATE office_sales_v1 SET order_id=? WHERE id=?',orderId,withoutRep);
 let r=(await client.get(url('2025-01')).set(auth)).body;assert.equal(r.unassignedTotal,20);
 // A pre-migration invoice with no attribution row uses its order's historical owner.
 instance.store.run('DELETE FROM office_sale_rep_v1 WHERE sale_id=?',withoutRep);
 r=(await client.get(url('2025-01')).set(auth)).body;assert.equal(r.unassignedTotal,0);assert.equal(r.reps.find((x:any)=>x.id===repA.id).amount,220);
 // After deletion the snapshot no longer proves account identity and must not claim separation.
 const gone=await client.delete(`/api/reps/${repA.id}`).set(auth).send({confirm:true});assert.equal(gone.status,200,JSON.stringify(gone.body));
 r=(await client.get(url('2025-01')).set(auth)).body;assert.equal(r.unassignedTotal,220);assert.equal(r.total,520);assert.ok(!r.reps.some((x:any)=>x.name.includes('ALPHA')));
 const edge=dayBounds('2025-01-01','Africa/Cairo').start;
 instance.store.run('UPDATE office_sales_v1 SET created_at=? WHERE id=?',edge-1,saleB);
 r=(await client.get(url('2025-01')).set(auth)).body;assert.equal(r.total,220);
 r=(await client.get(url('2024')).set(auth)).body;assert.equal(r.total,300);assert.equal(r.items[0].month,'2024-12');
});

test('report includes more than ten customers, retains duplicate names separately and rejects malformed periods',async()=>{
 for(let i=0;i<12;i++){
  const customer=(await post('/api/customers',{name:`عميل رقم ${i}`})).customer;
  if(i<2)instance.store.run('UPDATE customers SET name=? WHERE id=?','عميل مكرر',customer.id); // old imports may contain duplicate names
  const id=randomUUID();await post('/api/sales',{id,customerId:customer.id,warehouseId:warehouse.id,repId:null,paid:0,lines:[{productId:productB.id,qty:1,price:1}]});
  instance.store.run('UPDATE office_sales_v1 SET created_at=? WHERE id=?',dayBounds('2023-08-07','Africa/Cairo').start,id);
 }
 const report=await client.get(url('2023-08')).set(auth);assert.equal(report.status,200);assert.equal(report.body.items.length,12);assert.equal(report.body.total,12);
 const duplicates=report.body.items.filter((x:any)=>x.customerName==='عميل مكرر');assert.equal(duplicates.length,2);assert.notEqual(duplicates[0].customerId,duplicates[1].customerId);
 for(const value of ['0000','2025-00','2025-1','10000','2025-01-01'])assert.equal((await client.get(url(value)).set(auth)).status,400,value);
});

test('a multi-page PDF retains every customer and repeats the table header',async()=>{
 for(let i=12;i<42;i++){
  const customer=(await post('/api/customers',{name:`عميل LONG${i}`})).customer,id=randomUUID();
  await post('/api/sales',{id,customerId:customer.id,warehouseId:warehouse.id,repId:null,paid:0,lines:[{productId:productB.id,qty:1,price:1}]});
  instance.store.run('UPDATE office_sales_v1 SET created_at=? WHERE id=?',dayBounds('2023-08-07','Africa/Cairo').start,id);
 }
 const pdf=await client.get(url('2023-08','.pdf')).set(auth);assert.equal(pdf.status,200);
 const doc=await getDocument({data:new Uint8Array(pdf.body),useSystemFonts:true}).promise;assert.ok(doc.numPages>1);
 let all='';for(let i=1;i<=doc.numPages;i++){const page=await doc.getPage(i),contents=await page.getTextContent();const text=contents.items.filter((x):x is Extract<(typeof contents.items)[number],{str:string}>=>'str' in x).map(x=>x.str).join('');all+=text;assert.ok(text.includes('الشهر'),`missing repeated header on page ${i}`);}
 for(let i=12;i<42;i++)assert.ok(all.includes(`LONG${i}`),`missing customer ${i}`);
});
