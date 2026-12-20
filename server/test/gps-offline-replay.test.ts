import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { replayLocationOutbox } from '../../mobile/src/locationQueue.js';
import type { GeoPoint } from '../../mobile/src/types.js';
import { IDBFactory } from 'fake-indexeddb';

/*
 * The web queue keeps its rows in IndexedDB (see `mobile/src/outboxStore.ts`). Each test below
 * starts from `freshQueue()`, which gives it an empty browser: a new database and a new
 * compatibility key. Without that, the first test's fixes would be replayed again in the second —
 * and the counts these tests assert on would be measuring the previous test.
 */
const storage=new Map<string,string>();
(globalThis as unknown as {localStorage:Storage}).localStorage={getItem:k=>storage.get(k)??null,setItem:(k,v)=>{storage.set(k,v);},removeItem:k=>{storage.delete(k);},clear:()=>storage.clear(),key:()=>null,length:0} as Storage;
// Model the origin-wide FIFO Web Lock shared by all queue instances.
let lockTail: Promise<unknown> = Promise.resolve();
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: (_name: string, _options: unknown, callback: () => unknown) => {
  const next = lockTail.then(callback); lockTail = next.catch(() => {}); return next;
} } } });
const {resetForTests}=await import('../../mobile/src/outboxStore.js');
const {createQueue}=await import('../../mobile/src/queue.web.js');
/*
 * One browser for the whole file, not one per test.
 *
 * These tests were written against a queue that kept its rows in `localStorage` and shared them
 * across the file: the first test leaves a rejected fix behind, and a later one takes it through a
 * manual retry. Giving each test a new database silently broke that — the retry test found nothing
 * to retry and failed with `0 !== 3` while the code under test was correct.
 *
 * Making them independent would be better and is a separate change: each would have to build the
 * state it needs instead of inheriting it. Until then, this file models one browser, which is what
 * it did before the queue moved to IndexedDB.
 */
(globalThis as unknown as {indexedDB:IDBFactory}).indexedDB=new IDBFactory();
resetForTests();
async function freshQueue(){ return createQueue(); }
const instance=createApp({dbPath:':memory:',production:false,adminEmail:'gps-offline@test.local',adminPassword:'AdminPassword123!',retentionDays:365,loginRateLimit:{windowMs:60000,limit:5000}});
const client=request(instance.app);test.after(async()=>instance.close());
const admin=(await client.post('/api/auth/login').send({email:'gps-offline@test.local',password:'AdminPassword123!'})).body.token;
await client.post('/api/reps').set('Authorization',`Bearer ${admin}`).send({name:'مهندس المزامنة',email:'gps-rep@test.local',password:'RepPassword123!',region:'الاسكندرية'});
const token=(await client.post('/api/auth/login').send({email:'gps-rep@test.local',password:'RepPassword123!'})).body.token;
const auth={Authorization:`Bearer ${token}`};
const start=await client.post('/api/shifts/start').set(auth).send({consentVersion:'1.0',deviceId:'gps-offline-phone',location:{lat:31.2,lng:29.9,accuracy:8}});
assert.equal(start.status,200);const shift=start.body.shift.id;
const now=Date.now(),hour=3600000;
instance.store.run('UPDATE shifts SET started_at=?,ended_at=? WHERE id=?',now-36*hour,now-25*hour,shift);
const makePoint=(id:string,at:number):GeoPoint=>({id,shiftId:shift,lat:31.2,lng:29.9,accuracy:8,speed:null,heading:null,battery:null,recordedAt:at});
const send=async(points:GeoPoint[])=>{const r=await client.post('/api/locations').set(auth).send({points});if(r.status!==200)throw Object.assign(new Error(r.body.error),{status:r.status,code:r.body.code});return r.body as {accepted:number;duplicates:number};};

test('old valid fixes are sent, rejected fixes remain, and valid newer work is not blocked',async()=>{
 const queue=await freshQueue();const old=makePoint(randomUUID(),now-30*hour),bad=makePoint(randomUUID(),now-20*hour),other=makePoint(randomUUID(),now-29*hour);
 for(const p of [old,bad,other])await queue.add('location',p);
 assert.equal(await replayLocationOutbox(await queue.listForReplay(200),queue,send),2);
 assert.equal(await queue.countRejectedLocations(),1);assert.equal(await queue.count(),1);
 assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM locations WHERE point_id IN (?,?)',old.id,other.id)?.n,2);
 assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM locations WHERE point_id=?',bad.id)?.n,0);
 assert.deepEqual(await queue.listForReplay(),[]);
 assert.equal((await queue.listForReplay(200,true))[0].key,bad.id);
 const later=makePoint(randomUUID(),now-28*hour);await queue.add('location',later);
 assert.equal(await replayLocationOutbox(await queue.listForReplay(),queue,send),1);assert.equal(await queue.count(),1);
});

test('a lost acknowledgement retries the same IDs without duplicate points',async()=>{
 const queue=await freshQueue();const p=makePoint(randomUUID(),now-27*hour);await queue.add('location',p);
 const lost=async(points:GeoPoint[])=>{await send(points);throw {status:0};};
 assert.equal(await replayLocationOutbox(await queue.listForReplay(),queue,lost),0);assert.equal(await queue.count(),2);
 assert.equal(await replayLocationOutbox(await queue.listForReplay(),queue,send),1);assert.equal(await queue.count(),1);
 assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM locations WHERE point_id=?',p.id)?.n,1);
});

test('unreadable or mismatched row and unconfirmed response never remove saved data',async()=>{
 const queue=await freshQueue();const p=makePoint(randomUUID(),now-26*hour);await queue.add('location',p);
 const items=await queue.listForReplay();const row=items.find(x=>x.key===p.id)!;
 const mismatched={...row,payload:JSON.stringify({...p,id:'different-key'})};
 let called=false;await replayLocationOutbox([mismatched],queue,async()=>{called=true;return {accepted:0,duplicates:0};});
 assert.equal(called,false);assert.ok((await queue.listForReplay(200,true)).find(x=>x.key===p.id)?.rejected);
 const q=makePoint(randomUUID(),now-26*hour);await queue.add('location',q);
 assert.equal(await replayLocationOutbox(await queue.listForReplay(),queue,async()=>({accepted:0,duplicates:0})),0);
 assert.ok((await queue.list()).some(x=>x.key===q.id));
});

test('manual retry sends previously rejected points when the server can accept them',async()=>{
 // Illustrates a reviewed/repaired shift boundary, without automatically altering one in production.
 instance.store.run('UPDATE shifts SET ended_at=? WHERE id=?',now-19*hour,shift);
 const queue=await freshQueue();const rows=await queue.listForReplay(200,true);
 assert.equal(rows.length,3);assert.equal(await replayLocationOutbox(rows,queue,send),3);
 assert.equal(await queue.count(),0);assert.equal(await queue.countRejectedLocations(),0);
});

test('GPS id replay confirms identical original point and rejects changed point without overwriting',async()=>{
 const point=makePoint(randomUUID(),now-25*hour);
 const first=await send([point]); assert.equal(first.accepted,1);
 const duplicate=await send([point]); assert.equal(duplicate.duplicates,1);
 const conflict=await client.post('/api/locations').set(auth).send({points:[{...point,lat:30.5}]});
 assert.equal(conflict.status,422);assert.equal(conflict.body.code,'LOCATION_ID_CONFLICT');
 assert.equal(instance.store.get('SELECT lat FROM locations WHERE user_id=(SELECT id FROM users WHERE email=?) AND point_id=?','gps-rep@test.local',point.id)?.lat,point.lat);
});

test('a real committed GPS batch whose confirmation times out remains saved and replays the same point',async()=>{
 const {readWithDeadline}=await import('../../mobile/src/readDeadline.js');
 const queue=await freshQueue();const p=makePoint(randomUUID(),now-24.5*hour);await queue.add('location',p);
 let finish!:(value:{accepted:number;duplicates:number})=>void;
 const waiting=new Promise<{accepted:number;duplicates:number}>(resolve=>{finish=resolve;});
 const lost=async(points:GeoPoint[])=>{
   assert.ok((await queue.list()).some(row=>row.key===p.id));
   const committed=await send(points);assert.equal(committed.accepted,1);
   try{return await readWithDeadline(()=>waiting,20);}finally{finish(committed);}
 };
 assert.equal(await replayLocationOutbox(await queue.listForReplay(),queue,lost),0);
 assert.ok((await queue.list()).some(row=>row.key===p.id));
 const replay=async(points:GeoPoint[])=>{assert.equal(points[0].id,p.id);const r=await send(points);assert.equal(r.duplicates,1);return r;};
 assert.equal(await replayLocationOutbox(await queue.listForReplay(),queue,replay),1);
 assert.ok(!(await queue.list()).some(row=>row.key===p.id));
 assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM locations WHERE point_id=?',p.id)?.n,1);
});

test('five simultaneous sends of the same GPS point store it only once',async()=>{
 const p=makePoint(randomUUID(),now-24.25*hour);
 const replies=await Promise.all(Array.from({length:5},()=>send([p])));
 assert.equal(replies.reduce((n,r)=>n+r.accepted,0),1);
 assert.equal(replies.reduce((n,r)=>n+r.duplicates,0),4);
 assert.equal(instance.store.get('SELECT COUNT(*) AS n FROM locations WHERE point_id=?',p.id)?.n,1);
});
