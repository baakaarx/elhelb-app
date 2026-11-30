import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {inflateRawSync} from 'node:zlib';
import request from 'supertest';
import {createApp} from '../src/app.js';
import {bookCustomer} from './book.js';

const instance=createApp({dbPath:':memory:',production:false,timezone:'Africa/Cairo',adminEmail:'visit-labels@test.local',adminPassword:'Password12345!'});
const client=request(instance.app),store=instance.store;test.after(async()=>instance.close());
const token=(await client.post('/api/auth/login').send({email:'visit-labels@test.local',password:'Password12345!'})).body.token,auth={Authorization:`Bearer ${token}`};
const rep=(await client.post('/api/reps').set(auth).send({name:'مهندس التصدير',email:'visit-labels-rep@test.local',password:'RepPassword123!',region:'الجيزة'})).body.user;
const repToken=(await client.post('/api/auth/login').send({email:'visit-labels-rep@test.local',password:'RepPassword123!'})).body.token,repAuth={Authorization:`Bearer ${repToken}`};
await client.post('/api/shifts/start').set(repAuth).send({consentVersion:'1.0',deviceId:'test-device',location:{lat:31.2,lng:29.9,accuracy:8}});
const id=randomUUID();const visit=await client.post('/api/visits/check-in').set(repAuth).send({id,customerId:bookCustomer(store,rep.id,'عميل التصدير'),purpose:'visit',location:{lat:31.2,lng:29.9,accuracy:8}});assert.equal(visit.status,201,JSON.stringify(visit.body));
function sheet(buffer:Buffer):string {
 let offset=0;while(buffer.readUInt32LE(offset)===0x04034b50){const method=buffer.readUInt16LE(offset+8),size=buffer.readUInt32LE(offset+18),nameLength=buffer.readUInt16LE(offset+26),extraLength=buffer.readUInt16LE(offset+28),name=buffer.subarray(offset+30,offset+30+nameLength).toString(),start=offset+30+nameLength+extraLength;if(name==='xl/worksheets/sheet1.xml')return (method===8?inflateRawSync(buffer.subarray(start,start+size)):buffer.subarray(start,start+size)).toString('utf8');offset=start+size;}throw new Error('missing worksheet');
}
const parseBinary=(res:NodeJS.ReadableStream,callback:(err:Error|null,body?:Buffer)=>void)=>{const chunks:Buffer[]=[];res.on('data',(x:Buffer)=>chunks.push(x));res.on('end',()=>callback(null,Buffer.concat(chunks)));res.on('error',(e:Error)=>callback(e));};

test('Excel and opt-in CSV label visits in Arabic while default machine CSV keeps codes',async()=>{
 const labels:Record<string,string>={visit:'زيارة',order:'طلبية',collection:'تحصيل ميداني قديم',note:'ملاحظة',issue:'مشكلة',other:'أخرى','legacy-custom':'legacy-custom'};
 for(const [code,label] of Object.entries(labels)){
  // Older imported databases can contain a value outside the current CHECK constraint.
  if(code==='legacy-custom')store.db.exec('PRAGMA ignore_check_constraints=ON');
  try{store.run('UPDATE visits SET purpose=? WHERE id=?',code,id);}finally{if(code==='legacy-custom')store.db.exec('PRAGMA ignore_check_constraints=OFF');}
  const xlsx=await client.get('/api/visits.xlsx').set(auth).buffer(true).parse(parseBinary);assert.equal(xlsx.status,200);assert.match(sheet(xlsx.body),new RegExp(`<c r="D2"[^>]*><is><t[^>]*>${label}</t></is></c>`));
  const csv=await client.get('/api/visits.csv').set(auth);assert.equal(csv.status,200);assert.ok(csv.text.includes(`"${code}"`));
  const arabic=await client.get('/api/visits.csv?labels=ar').set(auth);assert.equal(arabic.status,200);assert.ok(arabic.text.includes(`"${label}"`));
 }
});
