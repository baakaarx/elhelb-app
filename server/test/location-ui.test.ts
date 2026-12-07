import assert from 'node:assert/strict';
import test from 'node:test';
import { movementStatus, STALE_FIX_MS } from '../../dashboard/src/locationStatus.js';
import type { Rep } from '../../dashboard/src/types.js';
import { replayLocationOutbox, sendLocationChunks } from '../../mobile/src/locationQueue.js';
import type { GeoPoint, OutboxItem } from '../../mobile/src/types.js';

test('movement does not report a stale, weak or unavailable fix as moving or stopped', () => {
  const now = Date.now();
  const rep = { tracking: true, location: { recordedAt: now, accuracy: 10, speed: 0 } } as Rep;
  assert.match(movementStatus(rep, now), /واقف تقريبًا/);
  assert.match(movementStatus({ ...rep, location: { ...rep.location!, speed: 2 } }, now), /يتحرك تقريبًا/);
  assert.match(movementStatus({ ...rep, location: { ...rep.location!, accuracy: 212 } }, now), /ضعيفة/);
  assert.match(movementStatus({ ...rep, location: { ...rep.location!, speed: null } }, now), /غير متاحة/);
  // 91 seconds used to count as stale while the app only heartbeats once a minute.
  assert.match(movementStatus(rep, now + 91_000), /واقف تقريبًا/);
  assert.match(movementStatus(rep, now + STALE_FIX_MS + 1000), /لا إشارة/);
});

test('a bad GPS fix does not discard valid neighbours in the same batch', async () => {
  const points = ['good-1', 'bad', 'good-2'].map(id => ({ id } as GeoPoint));
  const sent: string[] = [], removed: string[] = [], rejected: string[] = [];
  const count = await sendLocationChunks(points, async chunk => {
    if (chunk.some(point => point.id === 'bad')) throw { status: 422 };
    sent.push(...chunk.map(point => point.id));
  }, async id => { removed.push(id); }, async id => { rejected.push(id); });
  assert.deepEqual(sent, ['good-1', 'good-2']);
  assert.deepEqual(removed, ['good-1', 'good-2']);
  assert.deepEqual(rejected, ['bad']);
  assert.equal(count, 2);
});

test('GPS queue retains points for authentication, rate-limit and server errors', async () => {
  for (const status of [0, 401, 429, 500]) {
    const removed: string[] = [];
    const count = await sendLocationChunks([{ id: 'point' } as GeoPoint], async () => { throw { status }; }, async id => { removed.push(id); }, async () => { throw Error('transient error must not reject'); });
    assert.equal(count, 0);
    assert.deepEqual(removed, []);
  }
});

test('a local deletion failure is not mistaken for a server rejection',async()=>{
 const removed:string[]=[],rejected:string[]=[];
 await assert.rejects(sendLocationChunks([{id:'one'} as GeoPoint,{id:'two'} as GeoPoint],async()=>{},async id=>{removed.push(id);throw {status:422};},async id=>{rejected.push(id); }));
 assert.deepEqual(removed,['one']);assert.deepEqual(rejected,[]);
});

test('one refused point costs one point, not the batch — and keeps the reason',async()=>{
 const removed:string[]=[],rejected:Array<{id:string;code?:string}>= [],sentBatches:number[]=[];
 const queue=[
  {id:'ok1'},{id:'ok2'},{id:'bad'},{id:'ok3'},
 ] as GeoPoint[];
 // Mirrors the server's new per-point verdict: three stored, one refused by name and by cause.
 const delivered=await sendLocationChunks(queue,async points=>{
  sentBatches.push(points.length);
  return points.filter(p=>p.id==='bad').map(p=>({id:p.id,code:'LOCATION_OUTSIDE_SHIFT'}));
 },async id=>{removed.push(id);},async (id,code)=>{rejected.push({id,code});});
 assert.equal(delivered,3,'three points reached the server');
 assert.deepEqual(rejected,[{id:'bad',code:'LOCATION_OUTSIDE_SHIFT'}],'the refused point is marked with its cause');
 assert.deepEqual(removed,['ok1','ok2','ok3'],'the good points left the queue');
 assert.deepEqual(sentBatches,[4],'one request, no bisect');
});

test('a point refused during a bisect still carries why it was refused',async()=>{
 // A 422 on a batch means one of its points is unpublishable and the server did not say which. The
 // chunk is halved until the offender stands alone, and that last refusal has to keep the code as
 // well: without it the same «نقطة لم يقبلها السيرفر» returns, which is what the engineer could
 // not act on.
 const rejected:Array<{id:string;code?:string}>= [];
 const delivered=await sendLocationChunks([{id:'a'},{id:'bad'},{id:'c'}] as GeoPoint[],
  async points=>{
    if (points.length > 1) throw Object.assign(new Error('refused'),{status:422,code:'LOCATION_IMPLAUSIBLE'});
    if (points[0].id === 'bad') throw Object.assign(new Error('refused'),{status:422,code:'LOCATION_IMPLAUSIBLE'});
    return [];
  },async()=>{},async (id,code)=>{rejected.push({id,code});});
 assert.equal(delivered,2);
 assert.deepEqual(rejected,[{id:'bad',code:'LOCATION_IMPLAUSIBLE'}]);
});

test('an unaccounted reply leaves the queue untouched for the next retry',async()=>{
 // The server must name every point: stored, duplicate, or refused. A reply that adds up to fewer
 // points than were sent cannot be trusted, so nothing is removed and nothing is marked rejected —
 // an unaccounted reply is not evidence that any one point was bad. The fixes stay queued.
 const items=[{key:'a',kind:'location',payload:JSON.stringify({id:'a'})},
  {key:'b',kind:'location',payload:JSON.stringify({id:'b'})}] as OutboxItem[];
 const removed:string[]=[],rejected:string[]=[];
 const sent=await replayLocationOutbox(items,
  {remove:async id=>{removed.push(id);},bump:async()=>{},reject:async id=>{rejected.push(id);}},
  async()=>({accepted:1,duplicates:0,refused:[]}));
 assert.equal(sent,0);
 assert.deepEqual(removed,[]);
 assert.deepEqual(rejected,[]);
});
