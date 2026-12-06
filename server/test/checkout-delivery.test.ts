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

/**
 * The hook used to drop the delivery outcome on the floor: `checkOut` returned `Promise<void>`,
 * so `CheckOutSheet` could not tell a confirmed result from one the phone is still holding. It
 * closed the sheet either way, telling the engineer the visit was finished while the office had
 * never seen it. His next attempt then read «نتيجة الزيارة محفوظة بالفعل وتنتظر المزامنة؛ لا
 * تكررها» — a queue message, not the reason.
 *
 * The lower layer was always right; the bug was the contract between it and the screen. These
 * assertions pin that contract so a future refactor cannot silence it again.
 */
test('every non-confirmed outcome is a reason the sheet can show, never a silent success', async () => {
  const cases: Array<[number | 'disk', string]> = [[0, 'connection'], [401, 'session'], [500, 'connection'], [409, 'rejected'], ['disk', 'storage']];
  for (const [status, reason] of cases) {
    const result = await deliverCheckoutSafely('visit-2', body, {
      async save() {},
      async send() { if (status !== 'disk') throw Object.assign(Error('failure'), { status }); },
      async remove() { if (status === 'disk') throw Error('disk'); },
      async reject() {},
    }, false);
    assert.equal(result.status, 'queued', `HTTP ${status} must not report success`);
    assert.equal((result as { reason?: string }).reason, reason, `HTTP ${status} reason`);
  }
  // Only a real reply produces 'sent' — the one value that lets the sheet close.
  const ok = await deliverCheckoutSafely('visit-3', body, { async save() {}, async send() {}, async remove() {}, async reject() {} }, false);
  assert.deepEqual(ok, { status: 'sent' });
});
