import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import type { OutboxItem } from '../../mobile/src/types.js';

/**
 * The web outbox's ordering and eviction rules. Two things used to go wrong once it filled:
 * reports and fixes were silently evicted, and a long stretch of fixes starved a queued report.
 * All pending work must survive, with actions replayed before fixes.
 *
 * The queue's rows live in IndexedDB now (see `mobile/src/outboxStore.ts` for why). This file
 * exercises the rules, not the storage, so each test starts from an empty browser: a fresh
 * `IDBFactory` and a cleared `localStorage`. `store` stays the compatibility view the queue keeps
 * in step, which is what `readRaw` below reads — the same key the e2e specs read.
 */
const store = new Map<string, string>();
let rejectWrites = false;
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => {
    // The quota failure the queue must survive. It is raised from the compatibility copy, which
    // the queue treats as best-effort — so a rejected write here must not fail the mutation. The
    // test that models a full store drives the database instead; see `fullOutbox`.
    if (rejectWrites) throw new Error('quota exceeded');
    store.set(key, value);
  },
  removeItem: (key: string) => { store.delete(key); },
  clear: () => store.clear(),
  key: () => null,
  length: 0,
} as unknown as Storage;

const { resetForTests } = await import('../../mobile/src/outboxStore.js');

/**
 * Make the next write to the database fail, the way a full origin does.
 *
 * `fake-indexeddb` has no quota, so the failure is injected at the one place every mutation goes
 * through: the store's `put`. It stays installed until `restore()`, so a test can assert that the
 * failure is reported and that nothing was evicted — the two things a full phone must get right.
 */
function fullOutbox(): { restore: () => void } {
  /*
   * A full origin fails the write, not the open. `fake-indexeddb` has no quota, so the failure is
   * injected where every mutation ends up: `put` on the object store. The prototype is reached
   * through a live store rather than a global constructor, because the constructor is not exported
   * to the global scope in this environment.
   */
  const database = (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB;
  const original = database.open.bind(database);
  let restorePut: (() => void) | null = null;
  (database as unknown as { open: (...args: unknown[]) => IDBOpenDBRequest }).open = ((...args: unknown[]) => {
    const req = original(...(args as [string, number]));
    const onSuccess = () => {
      const store = req.result.transaction('outbox', 'readwrite').objectStore('outbox');
      const proto = Object.getPrototypeOf(store) as { put: IDBObjectStore['put'] };
      const put = proto.put;
      proto.put = function failingPut() { throw new Error('QuotaExceededError'); };
      restorePut = () => { proto.put = put; };
    };
    req.addEventListener('success', onSuccess);
    return req;
  }) as IDBFactory['open'];
  return {
    restore() {
      (database as unknown as { open: IDBFactory['open'] }).open = original;
      restorePut?.();
    },
  };
}
/** A fresh browser: new database, new compatibility key. */
function newBrowser(): void {
  (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
  store.clear();
  rejectWrites = false;
  resetForTests();
}
newBrowser();

// Model the origin-wide FIFO Web Lock shared by all queue instances.
let lockTail: Promise<unknown> = Promise.resolve();
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: (_name: string, _options: unknown, callback: () => unknown) => {
  const next = lockTail.then(callback); lockTail = next.catch(() => {}); return next;
} } } });
const { createQueue } = await import('../../mobile/src/queue.web.js');
const KEY = 'mandoub.outbox';
const readRaw = () => JSON.parse(store.get(KEY) ?? '[]') as OutboxItem[];

test('reports are flushed before an older backlog of fixes', async () => {
  newBrowser();
  const queue = await createQueue();
  const now = Date.now();
  for (let i = 0; i < 5; i++) await queue.add('location', { id: `fix-${i}`, lat: 31.2, lng: 29.9, recordedAt: now - 10_000 + i });
  await queue.add('report', { id: 'rep-1', note: 'تحصيل ٥٠٠' });

  const order = (await queue.list(3)).map(item => item.key);
  assert.deepEqual(order, ['rep-1', 'fix-0', 'fix-1'], `got ${order.join(',')}`);
});

test('a long GPS backlog preserves all fixes and reports', async () => {
  newBrowser();
  const queue = await createQueue();
  await queue.add('report', { id: 'rep-2' });
  for (let i = 0; i < 600; i++) await queue.add('location', { id: `fix-${i}` });

  const keys = readRaw().map(item => item.key);
  assert.equal(keys.length, 601);
  assert.ok(keys.includes('rep-2'), 'the queued report was evicted by the fix backlog');
  assert.ok(keys.includes('fix-0'), 'the oldest fix must stay until confirmed by the server');
});

test('the soft cap never evicts offline visits when no GPS fixes can be dropped', async () => {
  newBrowser();
  const queue = await createQueue();
  for (let i = 0; i < 501; i++) {
    await queue.add('visit-checkout', { id: `checkout:visit-${i}`, visitId: `visit-${i}`, body: { outcome: 'تم' } });
  }
  const keys = readRaw().map(item => item.key);
  assert.equal(keys.length, 501, 'important work may exceed the soft item cap');
  assert.ok(keys.includes('checkout:visit-0'), 'the oldest unsent visit is still present');
});

test('a full browser store reports that an offline visit was not saved', async () => {
  /*
   * A full origin is a real condition on a phone that has been collecting GPS fixes for a week,
   * and it must fail loudly rather than claim a saved row. The failure is now raised by IndexedDB,
   * so the test makes the database itself fail — the same way the quota does — instead of failing
   * the compatibility copy, which the queue deliberately treats as best-effort.
   */
  newBrowser();
  const queue = await createQueue();
  const full = fullOutbox();
  try {
    await assert.rejects(
      queue.add('visit-checkin', { id: 'visit-no-space', customerName: 'عميل' }),
      /مساحة حفظ البيانات على الهاتف ممتلئة/,
    );
  } finally { full.restore(); }
  assert.equal(readRaw().length, 0, 'nothing was claimed as saved when the write failed');
});

test('corrupt local outbox content is preserved instead of treated as an empty queue', async () => {
  newBrowser();
  const queue = await createQueue();
  for (const raw of ['{broken', JSON.stringify([{}]), JSON.stringify({ items: [] })]) {
    store.set(KEY, raw);
    await assert.rejects(queue.count(), /تعذّر قراءة البيانات المعلّقة/);
    await assert.rejects(queue.add('report', { id: 'must-not-overwrite' }), /تعذّر قراءة البيانات المعلّقة/);
    assert.equal(store.get(KEY), raw, 'a failed read must not destroy the stored bytes');
  }
});

test('a visit typed with no signal is never evicted by fixes, and is retried before them', async () => {
  newBrowser();
  const queue = await createQueue();
  // The queued payload is the check-in body itself: its `id` is the queue key.
  await queue.add('visit-checkin', { id: 'v-1', customerName: 'عميل', recordedAt: Date.now() });
  for (let i = 0; i < 600; i++) await queue.add('location', { id: `fix-${i}`, lat: 31.2, lng: 29.9, recordedAt: Date.now() });

  const keys = readRaw().map(item => item.key);
  assert.ok(keys.includes('v-1'), 'the visit was evicted');
  assert.equal((await queue.list(1))[0].key, 'v-1', 'a visit goes out before the fix backlog');
});

test('a check-in sent in the same millisecond is ordered before its check-out', async () => {
  newBrowser();
  const queue = await createQueue();
  const originalNow = Date.now;
  Date.now = () => 12345;
  try {
    await queue.add('visit-checkin', { id: 'visit-same-ms', customerName: 'عميل', recordedAt: 12345 });
    await queue.add('visit-checkout', { id: 'checkout:visit-same-ms', visitId: 'visit-same-ms', body: { outcome: 'تم', recordedAt: 12345 } });
    assert.deepEqual((await queue.list()).map(item => item.kind), ['visit-checkin', 'visit-checkout']);
    assert.equal(await queue.count('visit-checkin'), 1);
    assert.equal(await queue.count('visit-checkout'), 1);
    assert.equal(await queue.count(), 2);
  } finally { Date.now = originalNow; }
});

test('two visits closed with no signal both survive the queue', async () => {
  newBrowser();
  const queue = await createQueue();
  // The payload carries its queue key as `id`; the body itself never does.
  await queue.add('visit-checkout', { id: 'checkout:v-1', visitId: 'v-1', body: { outcome: 'مكتملة', recordedAt: Date.now() } });
  await queue.add('visit-checkout', { id: 'checkout:v-2', visitId: 'v-2', body: { outcome: 'مكتملة', recordedAt: Date.now() } });
  const keys = readRaw().map(item => item.key).sort();
  assert.deepEqual(keys, ['checkout:v-1', 'checkout:v-2']);

  // And a payload that names no key at all no longer collides with the previous one.
  await queue.add('report', { note: 'بدون id' });
  await queue.add('report', { note: 'بدون id كذلك' });
  assert.equal(readRaw().length, 4, 'an id-less payload must not be de-duplicated away');
});

test('offline orders survive reading and reloading the web queue', async () => {
  newBrowser();
  const queue = await createQueue();
  const order = { id: 'order-offline', customerId: 'customer', notes: '', lines: [{ productId: 'item', qty: 4 }], recordedAt: 123 };
  await queue.add('order', order);
  assert.equal(await queue.count('order'), 1);
  const reopened = await createQueue();
  const items = await reopened.list();
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'order');
  assert.deepEqual(JSON.parse(items[0].payload), order);
});


test('rejected actions cannot starve later work while visit dependencies stay in order', async () => {
  newBrowser();
  const queue = await createQueue();
  for (let i = 0; i < 205; i++) {
    await queue.add('visit-checkin', { id: `rejected-${i}` });
    await queue.reject(`rejected-${i}`);
  }
  await queue.add('visit-checkout', { id: 'checkout:rejected-0', visitId: 'rejected-0', body: {} });
  await queue.add('order', { id: 'independent-order' });
  await queue.add('location', { id: 'gps' });
  const items = await queue.listForReplay(1);
  assert.equal(items.length, 208);
  assert.equal(items[0].key, 'rejected-0');
  assert.ok(items.findIndex(item => item.key === 'checkout:rejected-0') > 0);
  assert.ok(items.some(item => item.key === 'independent-order'));
  assert.equal(items.at(-1)?.key, 'gps');
});

test('a reused key never silently discards different offline work', async () => {
  newBrowser();
  const queue = await createQueue();
  const original = { id: 'same-key', customerId: 'a', lines: [{ qty: 1 }] };
  await queue.add('order', original);
  await queue.add('order', original); // A genuine retry stays idempotent.
  await assert.rejects(queue.add('order', { ...original, lines: [{ qty: 2 }] }), /الطلب الجديد لم يُحفظ/);
  await assert.rejects(queue.add('report', original), /الطلب الجديد لم يُحفظ/);
  const items = await queue.list();
  assert.equal(items.length, 1);
  assert.deepEqual(JSON.parse(items[0].payload), original);
});

test('quota failure never evicts existing locations to save a new action', async () => {
  /*
   * A full origin must refuse the new row and keep the old ones.
   *
   * The failure is injected on the live object store's `put`, not on `open`: the queue holds an
   * open connection by now, so patching `open` would only affect a connection nobody makes. That
   * is what a full quota looks like to the code — a write that throws while the rows already on
   * disk stay where they are.
   */
  newBrowser(); const queue=await createQueue();
  await queue.add('location',{id:'keep-gps',recordedAt:1});

  const factory = (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB;
  const open = factory.open.bind(factory);
  let patched: { proto: { put: IDBObjectStore['put'] }; original: IDBObjectStore['put'] } | null = null;
  (factory as unknown as { open: IDBFactory['open'] }).open = ((...args: [string, number]) => {
    const req = open(...args);
    req.addEventListener('success', () => {
      const store = req.result.transaction('outbox', 'readwrite').objectStore('outbox');
      const proto = Object.getPrototypeOf(store) as { put: IDBObjectStore['put'] };
      const original = proto.put;
      patched = { proto, original };
      proto.put = function failingPut() { throw new Error('QuotaExceededError'); };
    });
    return req;
  }) as IDBFactory['open'];
  resetForTests();

  try { await assert.rejects(queue.add('report',{id:'report-cannot-fit'}),/مساحة حفظ البيانات على الهاتف ممتلئة/); }
  finally {
    (factory as unknown as { open: IDBFactory['open'] }).open = open;
    if (patched) patched.proto.put = patched.original;
    resetForTests();
  }
  assert.equal((await queue.list())[0].key,'keep-gps','the saved fix was evicted by a failed write');
});

test('rejected locations remain on the device but cannot starve fresh fixes',async()=>{
  newBrowser();const queue=await createQueue();
  for(let i=0;i<205;i++){await queue.add('location',{id:`old-${i}`});await queue.reject(`old-${i}`);}
  await queue.add('location',{id:'new-gps'});
  assert.equal(await queue.countRejectedLocations(),205);
  assert.deepEqual((await queue.listForReplay(2)).map(x=>x.key),['new-gps']);
  assert.deepEqual((await queue.listForReplay(2,true)).map(x=>x.key),['old-0','old-1']);
  await queue.bump('old-0');await queue.bump('old-1');
  assert.deepEqual((await queue.listForReplay(2,true)).map(x=>x.key),['old-2','old-3'], 'repeated manual retries eventually reach the rest');
  assert.equal(await queue.count(),206);
});

test('independent tabs serialize every mutation and preserve legacy localStorage data', async () => {
  newBrowser();
  store.set(KEY, JSON.stringify([{key:'old',kind:'report',payload:'{"id":"old"}',createdAt:1,attempts:0}]));
  const a=await createQueue(), b=await createQueue();
  await Promise.all([a.add('report',{id:'a'}),b.add('report',{id:'b'}),a.bump('old'),b.reject('old')]);
  assert.deepEqual(new Set(readRaw().map(x=>x.key)),new Set(['old','a','b']));
  assert.equal(readRaw().find(x=>x.key==='old')?.attempts,1);
  assert.equal(readRaw().find(x=>x.key==='old')?.rejected,true);
  await Promise.all([a.remove('a'),b.unreject('old'),b.add('report',{id:'c'})]);
  assert.deepEqual(new Set(readRaw().map(x=>x.key)),new Set(['old','b','c']));
});

test('missing browser locks fails closed without altering or clearing pending data', async () => {
  /*
   * Two things are asserted, and both matter to someone whose browser cannot send.
   *
   * **Reading still works.** The pending rows are shown; hiding them would leave the engineer with
   * an empty screen and no way to know their day's work is still on the phone.
   *
   * **Writing is refused**, and nothing is altered by the refusal. The rows are compared through
   * the queue — after the migration the queue's copy is in the database, not in `localStorage`,
   * so snapshotting the old key would compare two empty strings and pass without testing anything.
   */
  newBrowser(); store.set(KEY,'[{"key":"old","kind":"report","payload":"{}","createdAt":1,"attempts":0}]');
  const original=globalThis.navigator;
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{}});
  try {
    const queue=await createQueue();
    const before = JSON.stringify(await queue.list());
    assert.equal((await queue.list()).length,1);
    for(const op of [()=>queue.add('report',{id:'new'}),()=>queue.remove('old'),()=>queue.bump('old'),()=>queue.reject('old'),()=>queue.unreject('old'),()=>queue.clear()])
      await assert.rejects(op,/HTTPS/);
    assert.equal(JSON.stringify(await queue.list()), before, 'a refused write must leave the queue byte-for-byte as it was');
  } finally {Object.defineProperty(globalThis,'navigator',{configurable:true,value:original});}
});

test('concurrent accounts cannot claim and mix an empty outbox', async () => {
  newBrowser();
  const a = await createQueue(), b = await createQueue();
  const results = await Promise.allSettled([
    a.addOwned('report', {id:'owner-a'}, 'A', null),
    b.addOwned('report', {id:'owner-b'}, 'B', null),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const snapshot = await a.snapshot(null);
  assert.equal(snapshot.count, 1);
  assert.equal(snapshot.owner, results[0].status === 'fulfilled' ? 'A' : 'B');
  assert.equal(await b.clearOwned(snapshot.owner === 'A' ? 'B' : 'A', null), false);
  assert.equal((await a.snapshot(null)).count, 1);
});

test('unowned legacy work is not silently adopted or overwritten', async () => {
  newBrowser();
  const q = await createQueue();
  await q.add('report', {id:'old'});
  await assert.rejects(q.addOwned('report', {id:'new'}, 'A', null));
  assert.equal((await q.snapshot(null)).count, 1);
});

test('account deletion preserves a concurrent owned addition after the empty sync check', async () => {
  newBrowser();
  const queue = await createQueue();
  const { deleteAccountAfterSync } = await import('../../mobile/src/accountDeletion.js');
  await deleteAccountAfterSync({
    sync: async () => ({ pending: (await queue.snapshot(null, 0)).count }),
    erase: async () => { await queue.addOwned('order', { id: 'late-order' }, 'deleted-owner', null); },
    after: async () => {},
  });
  assert.deepEqual(readRaw().map(item => item.key), ['late-order']);
  assert.equal(await queue.owner(null), 'deleted-owner');
});

test('unreadable or foreign-owned work blocks deletion and survives an explicit override', async () => {
  newBrowser();
  const queue = await createQueue();
  const { deleteAccountAfterSync } = await import('../../mobile/src/accountDeletion.js');
  await queue.addOwned('order', { id: 'foreign-order' }, 'other-owner', null);
  let requests = 0;
  const sync = async () => {
    const snapshot = await queue.snapshot(null, 0);
    return { pending: snapshot.count, blockedByOwner: snapshot.owner !== 'current-user' };
  };
  const ops = { sync, erase: async () => { requests++; }, after: async () => {} };
  await assert.rejects(deleteAccountAfterSync(ops));
  assert.equal(requests, 0);
  await deleteAccountAfterSync({ ...ops, allowUnverified: true });
  assert.equal(requests, 1);
  assert.equal(await queue.owner(null), 'other-owner');
  assert.deepEqual(readRaw().map(item => item.key), ['foreign-order']);
  store.set(KEY, '{corrupt');
  await assert.rejects(deleteAccountAfterSync(ops));
  assert.equal(requests, 1);
  await deleteAccountAfterSync({ ...ops, allowUnverified: true });
  assert.equal(store.get(KEY), '{corrupt');
});
