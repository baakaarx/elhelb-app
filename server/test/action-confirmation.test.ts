import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmedCheckIn, confirmedCheckOut, confirmedDailyReport, confirmedIdleReport, confirmedReport } from '../../mobile/src/actionConfirmation.js';
import type { DailyReportInput, ReportInput, VisitInput } from '../../mobile/src/types.js';
import { replayOutboxActions } from '../../mobile/src/outboxReplay.js';
import { resolveIdleAttempt } from '../../mobile/src/idleAttempt.js';

const report:ReportInput={id:'r',type:'note',title:'تقرير',body:'شرح',customer:'عميل',amount:null,location:null};
const daily:DailyReportInput={version:1,id:'d',engineerName:'مهندس',reportDate:'2026-01-01',leftAt:'',returnedAt:'',circumstances:'',signedName:'مهندس',confirmed:true,location:null,visits:[{customerName:'عميل',governorate:'',district:'',village:'',phone:'',areaFeddan:null,crops:'',recommendations:'',outcome:''}]};
const visit:VisitInput={id:'v',customerId:'c',purpose:'visit',notes:'',location:{lat:31.2,lng:29.9,accuracy:8}};
test('report confirmations reject HTML, incomplete JSON and conflicting data',()=>{
 const saved={id:'r',type:'note',title:'تقرير',body:'شرح',customer:'عميل',amount:null,lat:null,lng:null,accuracy:null};
 assert.equal(confirmedReport(report,{duplicate:false,report:saved}),true);
 for(const response of [null,'<html>',{report:saved},{duplicate:true,report:{...saved,body:'مختلف'}}]) assert.equal(confirmedReport(report,response),false);
 const {location,confirmed,...rest}=daily;
 const row={...rest,lat:null,lng:null,accuracy:null};
 assert.equal(confirmedDailyReport(daily,{report:row,duplicate:false}),true);
 assert.equal(confirmedDailyReport(daily,{report:{...row,visits:[]},duplicate:true}),false);
 assert.equal(confirmedDailyReport(daily,{report:row}),false);
});
test('visit confirmations require the matching start and result',()=>{
 const start={id:'v',customerId:'c',purpose:'visit',inLat:31.2,inLng:29.9,inAccuracy:8};
 assert.equal(confirmedCheckIn(visit,{duplicate:false,visit:start}),true);
 assert.equal(confirmedCheckIn(visit,{duplicate:true,visit:{...start,customerId:'other'}}),false);
 const body={outcome:'تم',notes:'',location:null};
 const finish={id:'v',status:'closed',outcome:'تم',notes:'',outLat:null,outLng:null};
 assert.equal(confirmedCheckOut('v',body,{duplicate:false,visit:finish}),true);
 assert.equal(confirmedCheckOut('v',body,{duplicate:true,visit:{...finish,outcome:'نتيجة مختلفة'}}),false);
 assert.equal(confirmedCheckOut('v',body,null),false);
});
test('unconfirmed report stays in outbox and produces an explicit warning',async()=>{
 const removed:string[]=[],bumped:string[]=[];
 const result=await replayOutboxActions([{key:'r',kind:'report',payload:JSON.stringify(report)}] as any,{remove:async id=>{removed.push(id);},bump:async id=>{bumped.push(id);},reject:async()=>{},unreject:async()=>{}},{checkIn:async()=>{},checkOut:async()=>{},dailyReport:async()=>{},createOrder:async()=>{},report:async()=>{throw Object.assign(new Error('unknown response'),{status:503,code:'ACTION_CONFIRMATION_UNCERTAIN'});}});
 assert.deepEqual(removed,[]);assert.deepEqual(bumped,['r']);assert.match(result.notice!,/ما زالت على الهاتف/);
});

test('checkout confirmation requires request identity or the original offline time',()=>{
 const row={id:'v',status:'closed',outcome:'تم',notes:'',outLat:null,outLng:null,checkedOutAt:1000};
 const body={outcome:'تم',notes:'',location:null,recordedAt:2000};
 assert.equal(confirmedCheckOut('v',body,{duplicate:true,visit:row}),false);
 assert.equal(confirmedCheckOut('v',body,{duplicate:true,visit:row,checkoutRecordedAt:2000}),true);
 const identified={...body,requestId:'id',requestCapturedAt:2000};
 assert.equal(confirmedCheckOut('v',identified,{duplicate:true,visit:row,checkoutRecordedAt:2000}),false);
 assert.equal(confirmedCheckOut('v',identified,{duplicate:true,visit:row,checkoutRequestId:'id',checkoutCapturedAt:2000}),true);
});
test('an idle justification is confirmed only by the reply to its own request',()=>{
  assert.equal(confirmedIdleReport('idle-1',{id:'idle-1',idleMinutes:12,duplicate:false}),true);
  assert.equal(confirmedIdleReport('idle-1',{id:'idle-1',idleMinutes:12,duplicate:true}),true);
  for(const response of [null,'<html>ok</html>',{id:'other',idleMinutes:12,duplicate:false},{id:'idle-1',duplicate:false},{id:'idle-1',idleMinutes:'12',duplicate:false}]){
    assert.equal(confirmedIdleReport('idle-1',response),false,JSON.stringify(response));
  }
});
test('a retried idle justification keeps its ID and its original fix',async()=>{
  // The bug this replaces: the retry compared a fresh GPS reading with the saved one, failed
  // because the phone had moved, and filed a second row for a single stop.
  const saved={id:'idle-1',reason:'انتظار عميل في المزرعة',location:{lat:31.2001,lng:29.9003,accuracy:9}};
  let captured=0;
  const reuse=await resolveIdleAttempt(saved,saved.reason,async()=>{captured++;return {lat:31.2004,lng:29.9001,accuracy:14};},()=>{throw new Error('must not mint a second id');});
  assert.deepEqual(reuse,saved);
  assert.equal(captured,0,'a retry must not re-read the GPS');
  // The same reason after a lost reply is the same stop.
  const again=await resolveIdleAttempt({...saved},saved.reason,async()=>null,()=>'new');
  assert.equal(again?.id,'idle-1');
  // A rewritten reason is a different justification, with a new ID and a fresh fix.
  let next=0;
  const changed=await resolveIdleAttempt(saved,'عطل في السيارة على الطريق الزراعي',async()=>({lat:31.2002,lng:29.9,accuracy:20}),()=>`id-${++next}`);
  assert.equal(changed?.id,'id-1');
  assert.notEqual(changed?.reason,saved.reason);
  // Without a position nothing is sent, and no ID is minted for a record that cannot be saved.
  const missing=await resolveIdleAttempt(null,'انتظار عميل',async()=>null,()=>'never');
  assert.equal(missing,null);
});
