import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import type { GeoPoint } from '../../mobile/src/types.js';

/*
 * The shift window used to end five seconds after `ended_at`. But `ended_at` is stamped by the
 * server when the day is closed and the fixes are stamped by the phone, so a handset whose clock
 * runs a minute ahead had its last fix of the day refused as "outside the shift" — and the point
 * then sat on the phone forever, because the only remedy was the office rewriting the closing
 * time. The window is now widened by the tolerated clock skew at both ends, which is exactly the
 * uncertainty the two clocks already carry. These tests pin the widened edges and the refusal
 * just beyond them.
 */
const instance=createApp({dbPath:':memory:',production:false,adminEmail:'shift-tail@test.local',adminPassword:'AdminPassword123!',retentionDays:365,loginRateLimit:{windowMs:60000,limit:5000}});
const client=request(instance.app);
test.after(async()=>instance.close());
const admin=(await client.post('/api/auth/login').send({email:'shift-tail@test.local',password:'AdminPassword123!'})).body.token;
await client.post('/api/reps').set('Authorization',`Bearer ${admin}`).send({name:'مهندس الذيل',email:'shift-tail-rep@test.local',password:'RepPassword123!',region:'الاسكندرية'});
const token=(await client.post('/api/auth/login').send({email:'shift-tail-rep@test.local',password:'RepPassword123!'})).body.token;
const auth={Authorization:`Bearer ${token}`};
const start=await client.post('/api/shifts/start').set(auth).send({consentVersion:'1.0',deviceId:'shift-tail-phone',location:{lat:31.2,lng:29.9,accuracy:8}});
assert.equal(start.status,200);
const shift=start.body.shift.id;
const now=Date.now();
const started=now-3*3600000;
const ended=now-60*60000;
instance.store.run('UPDATE shifts SET started_at=?, ended_at=? WHERE id=?',started,ended,shift);
const point=(id:string,at:number):GeoPoint=>({id,shiftId:shift,lat:31.2,lng:29.9,accuracy:8,speed:null,heading:null,battery:null,recordedAt:at});
const storedIds=()=>instance.store.all('SELECT point_id FROM locations WHERE shift_id=?',shift).map((row:{point_id:string})=>row.point_id);

test('the first fix minutes before the recorded start and the tail fix minutes after the close belong to the shift',async()=>{
 const head=randomUUID(),inside=randomUUID(),tail=randomUUID();
 const response=await client.post('/api/locations').set(auth).send({points:[
   point(head,started-3*60000),
   point(inside,ended-5*60000),
   point(tail,ended+3*60000),
 ]});
 assert.equal(response.status,200);
 assert.equal(response.body.accepted,3,'head, interior and tail fixes are all stored');
 const stored=storedIds();
 for(const id of [head,inside,tail]) assert.ok(stored.includes(id),`${id} reached the table`);
});

test('a fix long after the close is still refused alone',async()=>{
 const late=randomUUID();
 const response=await client.post('/api/locations').set(auth).send({points:[point(late,ended+31*60000)]});
 assert.equal(response.status,200);
 assert.equal(response.body.accepted,0);
 assert.deepEqual(response.body.refused,[{id:late,code:'LOCATION_OUTSIDE_SHIFT'}]);
 assert.ok(!storedIds().includes(late),'the late fix was not stored');
});

test('eleven minutes after the close is beyond the tolerated skew and refused',async()=>{
 const beyond=randomUUID();
 const response=await client.post('/api/locations').set(auth).send({points:[point(beyond,ended+11*60000)]});
 assert.equal(response.status,200);
 assert.equal(response.body.accepted,0);
 assert.deepEqual(response.body.refused,[{id:beyond,code:'LOCATION_OUTSIDE_SHIFT'}]);
 assert.ok(!storedIds().includes(beyond),'the beyond-grace fix was not stored');
});
