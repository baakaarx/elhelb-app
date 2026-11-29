import assert from 'node:assert/strict';
import test from 'node:test';
import { createReplayBackoff } from '../../mobile/src/replayBackoff.js';
import { replayOutboxActions } from '../../mobile/src/outboxReplay.js';
import type { OutboxItem } from '../../mobile/src/types.js';

const row = (key:string, kind:OutboxItem['kind'], payload:unknown):OutboxItem => ({key,kind,payload:JSON.stringify(payload),createdAt:1,attempts:0,rejected:false});

test('transient failure paces one item without blocking unrelated work or visit dependencies', async () => {
  let now=1000;
  const backoff=createReplayBackoff(()=>now);
  const entries=[row('v','visit-checkin',{id:'v'}),row('end','visit-checkout',{id:'end',visitId:'v',body:{}}),row('other','report',{id:'other'})];
  const pending = new Map(entries.map(x=>[x.key,x]));
  const queue={
    async remove(key:string){pending.delete(key);},
    async bump(key:string){const r=pending.get(key);if(r)r.attempts++;},
    async reject(key:string){const r=pending.get(key);if(r)r.rejected=true;},
    async unreject(key:string){const r=pending.get(key);if(r)r.rejected=false;},
  };
  const calls:string[]=[]; let online=false;
  const send={
    async checkIn(){calls.push('visit');if(!online)throw Object.assign(new Error('offline'),{status:0});},
    async checkOut(){calls.push('checkout');},async report(){calls.push('report');},
    async dailyReport(){},async createOrder(){},
  };
  const automatic=()=>replayOutboxActions([...pending.values()],queue,send,{backoff,owner:'A'});
  assert.equal((await automatic()).sent,1);
  assert.deepEqual(calls,['visit','report']);
  assert.equal(pending.get('v')?.attempts,1);
  calls.length=0; const paused=await automatic();
  assert.deepEqual(calls,[]);assert.match(paused.notice!,/ما زالت محفوظة/);
  assert.deepEqual([...pending.keys()],['v','end']);
  assert.equal(pending.get('v')?.attempts,1);
  now+=15000; calls.length=0; await automatic();assert.deepEqual(calls,['visit']);
  now+=29999;calls.length=0;await automatic();assert.deepEqual(calls,[]);
  // The user can always retry immediately, without altering the saved ID or dependency order.
  online=true;const manual=await replayOutboxActions([...pending.values()],queue,send,{backoff,owner:'A',retryRejected:true});
  assert.equal(manual.sent,2);assert.deepEqual(calls,['visit','checkout']);assert.equal(pending.size,0);
  assert.equal(backoff.canAttempt('A',entries[0]),true);
});

test('backoff remains bounded, owner-specific and resilient to clock changes', () => {
  let time=0;const backoff=createReplayBackoff(()=>time,2);const a=row('same','order',{id:'same'});
  backoff.failure('A',a);assert.equal(backoff.canAttempt('A',a),false);assert.equal(backoff.canAttempt('B',a),true);
  for(let i=0;i<12;i++){time+=300000;backoff.failure('A',a);}
  assert.equal(backoff.canAttempt('A',a),false);time+=300000;assert.equal(backoff.canAttempt('A',a),true);
  backoff.failure('A',a);time-=1;assert.equal(backoff.canAttempt('A',a),true);
  backoff.failure('A',a);backoff.failure('A',row('b','order',{}));backoff.failure('A',row('c','order',{}));
  assert.equal(backoff.canAttempt('A',a),true,'oldest entry was evicted, not persisted or lost');
});

test('a 403 or 409 remains saved and paused for explicit manual review', async () => {
  for(const status of [403,409]) {
    let now=10;const backoff=createReplayBackoff(()=>now), entry=row('r','report',{id:'r'});let calls=0;
    const queue={async remove(){assert.fail('must remain');},async bump(){entry.attempts++;},async reject(){entry.rejected=true;},async unreject(){entry.rejected=false;}};
    const send={async checkIn(){},async checkOut(){},async dailyReport(){},async createOrder(){},async report(){calls++;throw Object.assign(new Error('راجع المكتب'),{status});}};
    const result=await replayOutboxActions([entry],queue,send,{owner:'A',backoff});
    assert.match(result.notice!,/راجع المكتب/);assert.equal(entry.rejected,true);
    now+=600000;await replayOutboxActions([entry],queue,send,{owner:'A',backoff});assert.equal(calls,1);
    await replayOutboxActions([entry],queue,send,{owner:'A',backoff,retryRejected:true});assert.equal(calls,2);
    assert.equal(entry.rejected,true);
  }
});
