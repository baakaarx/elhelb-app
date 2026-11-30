import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverReportSafely } from '../../mobile/src/reportDelivery.js';

const report = { id: 'report-1', title: 'تفاصيل التقرير' };
test('persist the exact report before sending, remove only after confirmed success', async () => {
  const calls: string[] = [];
  const result = await deliverReportSafely(report, {
    async save(value) { calls.push('save'); assert.deepEqual(value, report); },
    async send(value) { calls.push('send'); assert.deepEqual(value, report); },
    async remove(id) { calls.push('remove'); assert.equal(id, report.id); },
  });
  assert.deepEqual(calls, ['save', 'send', 'remove']);
  assert.deepEqual(result, { status: 'sent' });
});
test('storage failure prevents sending and uncertain outcomes retain the original report', async () => {
  let sent = false;
  await assert.rejects(deliverReportSafely(report, { async save() { throw Error('full'); }, async send() { sent = true; }, async remove() {} }), /full/);
  assert.equal(sent, false);
  for (const status of [0, 401, 408, 429, 500, 503]) {
    let saved: typeof report | undefined, removed = false;
    const result = await deliverReportSafely(report, { async save(value) { saved = value; }, async send() { throw Object.assign(Error('network'), {status}); }, async remove() { removed = true; } });
    assert.equal(result.status, 'queued'); assert.deepEqual(saved, report); assert.equal(removed, false);
  }
});
test('confirmation, failed removal and client-error responses never discard pending work', async () => {
  let removed = false;
  const uncertain = await deliverReportSafely(report, { async save() {}, async send() { throw Object.assign(Error('uncertain'), {status:503, code:'ACTION_CONFIRMATION_UNCERTAIN'}); }, async remove() { removed = true; } });
  assert.deepEqual(uncertain, { status:'queued', reason:'confirmation' }); assert.equal(removed, false);
  const deletionFailure = await deliverReportSafely(report, { async save() {}, async send() {}, async remove() { throw Error('storage'); } });
  assert.deepEqual(deletionFailure, {status:'queued', reason:'storage'});
  for(const status of [400,403,409,422]){
   let saved:typeof report|undefined;
   const result=await deliverReportSafely(report, { async save(value) {saved=value;}, async send() { throw Object.assign(Error('invalid'),{status}); }, async remove() { removed = true; } });
   assert.deepEqual(result,{status:'queued',reason:'confirmation'});assert.deepEqual(saved,report);assert.equal(removed,false);
  }
});

test('a server-deleted report stays on the phone for review even on the initial attempt', async () => {
  let saved: typeof report | undefined, removed = false;
  const result = await deliverReportSafely(report, {
    async save(value) { saved = value; },
    async send() { throw Object.assign(new Error('removed at office'), {status:409,code:'REPORT_DELETED'}); },
    async remove() { removed = true; },
  });
  assert.deepEqual(result, {status:'queued',reason:'confirmation'});
  assert.deepEqual(saved,report);assert.equal(removed,false);
});
