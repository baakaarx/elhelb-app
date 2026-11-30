import test from 'node:test';
import assert from 'node:assert/strict';
import {deliverCheckoutSafely} from '../../mobile/src/checkoutDelivery.js';
import type {CheckOutBody} from '../../mobile/src/api.js';
const body:CheckOutBody & {requestId:string;requestCapturedAt:number}={outcome:'تمت الزيارة',notes:'ملاحظة',amount:null,location:{lat:30,lng:31,accuracy:10},requestId:'request-1',requestCapturedAt:123};

test('save before network and remove only after confirmation',async()=>{
 const calls:string[]=[];
 const result=await deliverCheckoutSafely('visit-1',body,{async save(id,value){calls.push('save');assert.equal(id,'visit-1');assert.deepEqual(value,{...body,recordedAt:123});},async send(id,value){calls.push('send');assert.equal(id,'visit-1');assert.deepEqual(value,body);},async remove(key){calls.push('remove');assert.equal(key,'checkout:visit-1');},async reject(){assert.fail('unexpected reject');}},false);
 assert.deepEqual(calls,['save','send','remove']);assert.deepEqual(result,{status:'sent'});
});
test('storage failure prevents sending; pending check-in keeps its result for ordered replay',async()=>{
 let sent=false;
 const ops={async save(){throw Error('full');},async send(){sent=true;},async remove(){},async reject(){}};
 await assert.rejects(deliverCheckoutSafely('visit-1',body,ops,false),/full/);assert.equal(sent,false);
 const result=await deliverCheckoutSafely('visit-1',body,{...ops,async save(){}},true);assert.deepEqual(result,{status:'queued',reason:'dependency'});assert.equal(sent,false);
});
test('failed and uncertain sends never erase the saved result',async()=>{
 for(const status of [0,400,401,408,409,422,429,500]){
  let removed=false,rejected=false;
  const result=await deliverCheckoutSafely('visit-1',body,{async save(){},async send(){throw Object.assign(Error('failure'),{status});},async remove(){removed=true;},async reject(){rejected=true;}},false);
  assert.equal(result.status,'queued');assert.equal(removed,false);assert.equal(rejected,[400,409,422].includes(status));
 }
 const result=await deliverCheckoutSafely('visit-1',body,{async save(){},async send(){},async remove(){throw Error('disk');},async reject(){}},false);
 assert.deepEqual(result,{status:'queued',reason:'storage'});
});
