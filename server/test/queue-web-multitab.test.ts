import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';

/**
 * Two tabs, one outbox — the regression this file exists for, and the fix.
 *
 * History, because the shape of this file is the answer to a bug that was misdiagnosed twice.
 *
 * `e2e/outbox-lock.spec.ts` failed on CI for months with one signature: a tab was told its row
 * was saved, and the row was gone seconds later. It was written off as a Playwright/Chromium
 * propagation quirk. It was not. The web outbox kept its queue in `localStorage` and serialised
 * writes with `navigator.locks`; the lock worked, but `localStorage` is not made coherent by
 * holding it — Chromium keeps a per-renderer cache, another renderer's write arrives as a separate
 * notification with no ordering against the lock release, and the HTML standard calls storage racy
 * across processes. Two tabs took the lock in turn and still read different values for the same
 * key; the second write-back dropped the first tab's row, permanently.
 *
 * This file first proved that against the old implementation. The queue now keeps its rows in
 * IndexedDB, whose transactions go through the storage backend rather than a per-renderer cache,
 * so the same interleaving is safe. The tests below are the same interleavings, asserted the other
 * way round: they fail if anyone puts the queue back on `localStorage`.
 */

const { resetForTests } = await import('../../mobile/src/outboxStore.js');

/**
 * A fresh browser.
 *
 * A new `IDBFactory` is a new, empty storage area — `fake-indexeddb` keeps them independent. The
 * production code memoises one connection per page, which is correct for an application and wrong
 * for a test pretending to be several browsers in a row, so `resetForTests` drops it.
 */
function browser() {
  const local = new Map<string, string>();
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => { local.set(key, value); },
      removeItem: (key: string) => { local.delete(key); },
      clear: () => local.clear(),
      key: () => null,
      length: 0,
    } as unknown as Storage,
  });
  resetForTests();
  return local;
}

/** Web Locks, still required by the queue's callers. */
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { locks: { request: (_name: string, _options: unknown, cb: () => unknown) => Promise.resolve().then(cb) } },
});

const { createQueue } = await import('../../mobile/src/queue.web.js');
const readCompatibilityCopy = () => JSON.parse(localStorage.getItem('mandoub.outbox') ?? '[]') as Array<{ key: string }>;

test('the row the old implementation lost is kept', async () => {
  /*
   * The exact sequence that used to lose `a-1`. Each tab adds one row with no knowledge of the
   * other's write. Under `localStorage` the second write-back dropped the first row; a saved row
   * disappeared and never came back.
   */
  browser();
  localStorage.setItem('mandoub.outbox', JSON.stringify([]));
  const tabA = await createQueue();
  const tabB = await createQueue();

  await tabA.add('report', { id: 'a-1' });
  await tabB.add('report', { id: 'b-1' });

  const keys = (await tabA.list(10)).map(item => item.key).sort();
  assert.deepEqual(keys, ['a-1', 'b-1'], `the queue lost a row: ${keys.join(',') || 'nothing'}`);
  assert.deepEqual((await tabB.list(10)).map(item => item.key).sort(), ['a-1', 'b-1'], 'the other tab sees a different queue');
});

test('a hundred interleaved writes from two tabs all survive', async () => {
  /*
   * The CI failure was fifty adds from each of two tabs. Every add that resolves must be in the
   * queue afterwards; the assertion is on the missing set, so a failure names the rows.
   */
  browser();
  localStorage.setItem('mandoub.outbox', JSON.stringify([]));
  const tabA = await createQueue();
  const tabB = await createQueue();

  const savedA: string[] = [];
  const savedB: string[] = [];
  await Promise.all([
    Promise.all(Array.from({ length: 50 }, async (_, i) => { await tabA.add('report', { id: `a-${i}` }); savedA.push(`a-${i}`); })),
    Promise.all(Array.from({ length: 50 }, async (_, i) => { await tabB.add('report', { id: `b-${i}` }); savedB.push(`b-${i}`); })),
  ]);

  const keys = new Set((await tabA.list(500)).map(item => item.key));
  const missing = [...savedA, ...savedB].filter(key => !keys.has(key));
  assert.deepEqual(missing, [], `rows reported saved and then lost: ${missing.join(',')}`);
  assert.equal(keys.size, 100, `expected 100 rows, found ${keys.size}`);
});

test('a concurrent bump is not lost either', async () => {
  /*
   * The second half of the browser test. Both tabs bump the same row; two increments must land.
   * A read outside the transaction would see one and write it back, which is the same lost-update
   * shape as the adds above and is why the bump reads inside the mutation.
   */
  browser();
  localStorage.setItem('mandoub.outbox', JSON.stringify([{ key: 'legacy', kind: 'report', payload: '{"id":"legacy"}', createdAt: 1, attempts: 0 }]));
  const tabA = await createQueue();
  const tabB = await createQueue();

  await Promise.all([tabA.bump('legacy'), tabB.bump('legacy')]);

  const row = (await tabA.list(10)).find(item => item.key === 'legacy');
  assert.equal(row?.attempts, 2, `one increment was lost: attempts=${row?.attempts}`);
});

test('a write that runs before any read does not erase the queue being migrated', async () => {
  /*
   * The first write after an upgrade must not lose the work the previous build left behind.
   *
   * `mutateQueue` used to read straight from the database. A browser that had just upgraded still
   * had its rows in `localStorage` and an empty database, so a `bump` that ran before any read
   * mutated an empty queue and wrote `[]` back — one `attempts` increment erasing everything the
   * engineer had queued offline. Nothing about the call looked wrong, and no test caught it: the
   * existing ones all read before they wrote.
   */
  const local = browser();
  local.set('mandoub.outbox', JSON.stringify([
    { key: 'queued-1', kind: 'report', payload: '{"id":"queued-1"}', createdAt: 1, attempts: 0 },
    { key: 'queued-2', kind: 'order', payload: '{"id":"queued-2"}', createdAt: 2, attempts: 0 },
  ]));
  const tab = await createQueue();

  // No `list()`, no `snapshot()` — the first thing this tab does is write.
  await tab.bump('queued-1');

  const rows = await tab.list(10);
  assert.deepEqual(rows.map(row => row.key).sort(), ['queued-1', 'queued-2'], `the first write erased the queue: ${rows.map(row => row.key).join(',') || 'nothing'}`);
  assert.equal(rows.find(row => row.key === 'queued-1')?.attempts, 1);
});

test('the compatibility copy never disagrees with the queue', async () => {
  /*
   * Eleven e2e specs and the support tooling read `mandoub.outbox`. It is a mirror, not a source
   * of truth, but a mirror that lags is just as misleading: support would read a queue that no
   * longer exists on the phone.
   */
  browser();
  localStorage.setItem('mandoub.outbox', JSON.stringify([]));
  const tabA = await createQueue();
  await tabA.add('report', { id: 'mirrored' });
  assert.deepEqual(readCompatibilityCopy().map(row => row.key), ['mirrored']);
  await tabA.remove('mirrored');
  assert.deepEqual(readCompatibilityCopy(), []);
});
