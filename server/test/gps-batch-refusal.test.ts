import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import type { GeoPoint } from '../../mobile/src/types.js';

/*
 * One bad fix used to cost the whole batch. The handler threw before writing anything, the phone
 * bisected on the 4xx (up to 2n-1 round trips), and a single stale point could lose a day of driving
 * on the connection that was already failing. These tests pin the replacement: the offender alone is
 * refused by name, everything else in the batch is stored, and the caller can tell the difference.
 */
const instance=createApp({dbPath:':memory:',production:false,adminEmail:'gps-batch@test.local',adminPassword:'AdminPassword123!',retentionDays:365,loginRateLimit:{windowMs:60000,limit:5000}});
const client=request(instance.app);
test.after(async()=>instance.close());
const admin=(await client.post('/api/auth/login').send({email:'gps-batch@test.local',password:'AdminPassword123!'})).body.token;
await client.post('/api/reps').set('Authorization',`Bearer ${admin}`).send({name:'مهندس الدفعة',email:'gps-batch-rep@test.local',password:'RepPassword123!',region:'الاسكندرية'});
const token=(await client.post('/api/auth/login').send({email:'gps-batch-rep@test.local',password:'RepPassword123!'})).body.token;
const auth={Authorization:`Bearer ${token}`};
const start=await client.post('/api/shifts/start').set(auth).send({consentVersion:'1.0',deviceId:'gps-batch-phone',location:{lat:31.2,lng:29.9,accuracy:8}});
assert.equal(start.status,200);
const shift=start.body.shift.id;
const started=Date.now()-60*60000;
instance.store.run('UPDATE shifts SET started_at=? WHERE id=?',started,shift);
// Real ids are UUIDs; the schema rejects anything else. Fixed here so the replay test sends the
// same ids as the first request.
const ids={ok1:randomUUID(),bad:randomUUID(),ok2:randomUUID(),ok3:randomUUID(),clean:randomUUID(),sum1:randomUUID(),sumBad:randomUUID()};
const point=(id:string,at:number):GeoPoint=>({id,shiftId:shift,lat:31.2,lng:29.9,accuracy:8,speed:null,heading:null,battery:null,recordedAt:at});

test('a point before the shift starts is refused alone, the other three are stored',async()=>{
 const points=[point(ids.ok1,started+600000),point(ids.bad,started-11*60000),point(ids.ok2,started+1200000),point(ids.ok3,started+1800000)];
 const response=await client.post('/api/locations').set(auth).send({points});
 assert.equal(response.status,200,'the batch is not refused as a whole');
 assert.equal(response.body.accepted,3,'three fixes were stored');
 assert.equal(response.body.duplicates,0,'none of them were retries');
 assert.deepEqual(response.body.refused,[{id:ids.bad,code:'LOCATION_OUTSIDE_SHIFT'}],'the offender is named with its reason');
 // The shift start itself records one fix, so compare only the ids this batch sent.
 const stored=instance.store.all('SELECT point_id FROM locations WHERE shift_id=?',shift).map((row:{point_id:string})=>row.point_id);
 assert.deepEqual(stored.filter(id=>id===ids.ok1||id===ids.ok2||id===ids.ok3||id===ids.bad).sort(),
  [ids.ok1,ids.ok2,ids.ok3].sort(),'the three good fixes reached the table');
});

test('replaying the same batch stores nothing twice and still names the offender',async()=>{
 const points=[point(ids.ok1,started+600000),point(ids.bad,started-11*60000),point(ids.ok2,started+1200000),point(ids.ok3,started+1800000)];
 const response=await client.post('/api/locations').set(auth).send({points});
 assert.equal(response.status,200);
 assert.equal(response.body.accepted,0,'an idempotent retry stores nothing new');
 assert.equal(response.body.duplicates,3,'the three stored fixes are recognised as duplicates');
 assert.deepEqual(response.body.refused,[{id:ids.bad,code:'LOCATION_OUTSIDE_SHIFT'}],'the same point is refused for the same reason');
});

test('a batch with nothing to refuse reports no refusals at all',async()=>{
 const response=await client.post('/api/locations').set(auth).send({points:[point(ids.clean,started+300000)]});
 assert.equal(response.status,200);
 assert.equal(response.body.accepted,1);
 assert.equal(response.body.refused,undefined,'the field is absent when empty, as before');
});

test('every reply accounts for every point sent',async()=>{
 // The phone checks this sum before it removes anything from its queue. A reply that leaves a point
 // uncounted cannot be trusted, so this is the contract the two sides share.
 const sent=[point(ids.sum1,started+2400000),point(ids.sumBad,started-1000)];
 const response=await client.post('/api/locations').set(auth).send({points:sent});
 assert.equal(response.body.accepted+response.body.duplicates+(response.body.refused?.length??0),sent.length,'stored + duplicates + refused equals the batch');
});

test('a fix no vehicle could have produced is refused alone, and the rest still lands',async()=>{
  // The phone cannot be trusted to spot a spoofed position: `mocked` is a flag the OS may not
  // provide, and its absence is accepted on purpose. So the server checks physics: ~180 km in two
  // minutes is refused, and — because of the per-point rule — only that point is.
  const hereId=randomUUID(), thereId=randomUUID(), afterId=randomUUID();
  const here=point(hereId,started+600000);
  const there={...point(thereId,started+720000),lat:30.0444,lng:31.2357};
  const after={...point(afterId,started+780000),lat:31.2002,lng:29.9188};
  const response=await client.post('/api/locations').set(auth).send({points:[here,there,after]});
  assert.equal(response.status,200);
  assert.equal(response.body.accepted,2,'the honest fixes are stored');
  assert.deepEqual(response.body.refused,[{id:thereId,code:'LOCATION_IMPLAUSIBLE'}],'the impossible one is named');
  const stored=instance.store.all('SELECT point_id FROM locations WHERE shift_id=?',shift).map((row:{point_id:string})=>row.point_id);
  assert.ok(stored.includes(hereId)&&stored.includes(afterId));
  assert.ok(!stored.includes(thereId),'the impossible fix never reached the table');
});
