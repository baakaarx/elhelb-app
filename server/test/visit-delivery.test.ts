import test from 'node:test';
import assert from 'node:assert/strict';
import {deliverVisitSafely} from '../../mobile/src/visitDelivery.js';
import type {VisitInput} from '../../mobile/src/types.js';
const visit:VisitInput={id:'visit-1',customerId:'customer-1',purpose:'visit',notes:'ملاحظة',location:{lat:30,lng:31,accuracy:10},deviceId:'device-1'};

test('persist first, then send a live visit and only remove after confirmation',async()=>{
 const calls:string[]=[];
 const result=await deliverVisitSafely(visit,{
  async save(v){calls.push('save');assert.deepEqual(v,{...visit,recordedAt:123});},
  async send(v){calls.push('send');assert.deepEqual(v,visit);},
  async remove(id){calls.push('remove');assert.equal(id,visit.id);},
 },123);
 assert.deepEqual(calls,['save','send','remove']);assert.deepEqual(result,{status:'sent'});
});
test('failed save prevents network; interruption and uncertain outcomes retain original id and time',async()=>{
 let sent=false;
 await assert.rejects(deliverVisitSafely(visit,{async save(){throw Error('full');},async send(){sent=true;},async remove(){}},123),/full/);assert.equal(sent,false);
 for(const status of [0,401,408,429,500,503]){
  let saved:any,removed=false;
  const result=await deliverVisitSafely(visit,{async save(v){saved=v;},async send(){throw Object.assign(Error('network'),{status});},async remove(){removed=true;}},123);
  assert.equal(result.status,'queued');assert.deepEqual(saved,{...visit,recordedAt:123});assert.equal(removed,false);
 }
});
test('conflicts and client-error responses never erase the original visit',async()=>{
 for(const code of ['ACTION_CONFIRMATION_UNCERTAIN','VISIT_ID_IN_USE']){
  let removed=false;const result=await deliverVisitSafely(visit,{async save(){},async send(){throw Object.assign(Error('uncertain'),{status:code==='VISIT_ID_IN_USE'?409:503,code});},async remove(){removed=true;}});
  assert.deepEqual(result,{status:'queued',reason:'confirmation'});assert.equal(removed,false);
 }
 for(const status of [400,403,409,422]){
  let saved:any,removed=false;
  const result=await deliverVisitSafely(visit,{async save(value){saved=value;},async send(){throw Object.assign(Error('invalid'),{status});},async remove(){removed=true;}},123);
  assert.deepEqual(result,{status:'queued',reason:'confirmation'});assert.deepEqual(saved,{...visit,recordedAt:123});assert.equal(removed,false);
 }
 assert.deepEqual(await deliverVisitSafely(visit,{async save(){},async send(){},async remove(){throw Error('full');}}),{status:'queued',reason:'storage'});
});
