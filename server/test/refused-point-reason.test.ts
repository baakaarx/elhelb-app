/**
 * What the engineer is told when the server refuses a GPS point.
 *
 * The screen used to say «في نقطة موقع محفوظة على الهاتف لم يقبلها السيرفر» and stop. That is true
 * and it is useless: the server has always named a cause, the three causes need three different
 * responses, and one of them — a clock running ahead — is fixed in the phone's settings in ten
 * seconds. The count alone could not tell the engineer which one he had.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeNativeOutbox, nativeLocationReplaySql } from '../../mobile/src/nativeOutboxSchema.js';

/** The native queue's two operations the reason depends on, on a real schema. */
function queue() {
  const db = new DatabaseSync(':memory:');
  initializeNativeOutbox({ execSync: (sql: string) => db.exec(sql), getAllSync: <T>(sql: string) => db.prepare(sql).all() as T[] });
  return {
    db,
    add: (key: string) => db.prepare("INSERT INTO outbox(key,kind,payload,created_at) VALUES(?,'location','{}',1)").run(key),
    reject: (key: string, code?: string) =>
      db.prepare('UPDATE outbox SET rejected=1, rejected_code=? WHERE key=?').run(code ?? null, key),
    /*
     * Spread each row into a plain object. `node:sqlite` returns null-prototype rows, which are not
     * deep-equal to literals — the difference is the driver's, not the queue's, so the test compares
     * the values rather than the prototypes.
     */
    reasons: () => (db.prepare(
      "SELECT COALESCE(rejected_code,'UNKNOWN') AS code, COUNT(*) AS count FROM outbox WHERE kind='location' AND rejected=1 GROUP BY code ORDER BY count DESC",
    ).all() as Array<{ code: string; count: number }>).map(r => ({ ...r })),
    /** Only the unfiltered replay reads the new column; the filtered one does not need it. */
    replayAll: () => db.prepare(nativeLocationReplaySql(true)).all(200) as Array<Record<string, unknown>>,
  };
}

test('the reason survives on the row, so the count can be explained', () => {
  const q = queue();
  q.add('a'); q.add('b'); q.add('c');
  q.reject('a', 'LOCATION_OUTSIDE_SHIFT');
  q.reject('b', 'LOCATION_OUTSIDE_SHIFT');
  q.reject('c', 'LOCATION_PINNED_PROVIDER');

  assert.deepEqual(q.reasons(), [
    { code: 'LOCATION_OUTSIDE_SHIFT', count: 2 },
    { code: 'LOCATION_PINNED_PROVIDER', count: 1 },
  ]);
  q.db.close();
});

test('a refusal written before the column existed is counted, not lost', () => {
  const q = queue();
  q.add('old');
  // Exactly what the previous build wrote: rejected, no reason.
  q.db.prepare('UPDATE outbox SET rejected=1 WHERE key=?').run('old');
  assert.deepEqual(q.reasons(), [{ code: 'UNKNOWN', count: 1 }]);
  q.db.close();
});

test('the replay query carries the reason, so a grouped count and the rows agree', () => {
  const q = queue();
  q.add('a');
  q.reject('a', 'CLOCK_SKEW');
  assert.equal(q.replayAll()[0].rejected_code, 'CLOCK_SKEW');
  q.db.close();
});

test('accepted points are never counted as refused', () => {
  const q = queue();
  q.add('ok');
  assert.deepEqual(q.reasons(), []);
  q.db.close();
});
