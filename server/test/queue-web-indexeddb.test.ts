import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';

/**
 * The web outbox after the move to IndexedDB: two tabs, one queue, nothing lost.
 *
 * `queue-web-multitab.test.ts` reproduces the defect that made `e2e/outbox-lock.spec.ts` red for
 * months — `localStorage` is not made coherent by holding a Web Lock, so two tabs read different
 * values for the same key and the second writes back an array without the first's row. This file
 * asserts the shape of the fix: the queue lives in IndexedDB, whose transactions go through the
 * storage backend, and the identical interleaving keeps both rows.
 *
 * `fake-indexeddb` gives a real implementation of the API — transactions, versioning, request
 * ordering — not a stub of the queue, so the ordering rules this file depends on are the real
 * ones: a request issued after an `await` inside a transaction throws `TransactionInactiveError`,
 * and the code passing here means it does not do that.
 */

/** A fresh browser: new storage area, new database, new locks. */
function browser() {
  const factory = new IDBFactory();
  const local = new Map<string, string>();
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: factory });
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
  return local;
}

/** Web Locks, as the queue's callers still require it. */
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { locks: { request: (_n: string, _o: unknown, cb: () => unknown) => Promise.resolve().then(cb) } },
});

/**
 * A queue connected to whatever storage this test just installed.
 *
 * `outboxStore` memoises its open connection, and a module instance is shared by everything that
 * imports it — so a new `IDBFactory` alone would leave the queue talking to the previous test's
 * database through the old connection. `resetForTests` is the supported way to drop it; the module
 * keeps one connection for the life of a page, which is right for an application and wrong for a
 * test that is pretending to be several browsers in a row.
 */
const { resetForTests } = await import('../../mobile/src/outboxStore.js');
async function freshQueue() {
  resetForTests();
  const module = await import('../../mobile/src/queue.web.js') as typeof import('../../mobile/src/queue.js');
  return module.createQueue();
}

const readRaw = () => JSON.parse(localStorage.getItem('mandoub.outbox') ?? '[]') as Array<{ key: string }>;

test('two tabs adding at the same time both keep their rows', async () => {
  const local = browser();
  local.set('mandoub.outbox', JSON.stringify([]));

  /*
   * Two `createQueue()` instances stand for the two tabs. In the old implementation each held its
   * own view of `localStorage`; here both go through the same IndexedDB, and the read-modify-write
   * of each add is one transaction. Nothing is serialised by the test: the adds are started
   * together and awaited together.
   */
  const tabA = await freshQueue();
  const tabB = await freshQueue();

  const savedA: string[] = [];
  const savedB: string[] = [];
  await Promise.all([
    Promise.all(Array.from({ length: 50 }, async (_, i) => {
      await tabA.add('report', { id: `a-${i}` });
      savedA.push(`a-${i}`);
    })),
    Promise.all(Array.from({ length: 50 }, async (_, i) => {
      await tabB.add('report', { id: `b-${i}` });
      savedB.push(`b-${i}`);
    })),
  ]);

  const keys = new Set((await tabA.list(500)).map(item => item.key));
  const missing = [...savedA, ...savedB].filter(key => !keys.has(key));
  assert.deepEqual(missing, [], `rows reported saved and then lost: ${missing.join(',')}`);
  assert.equal(keys.size, 100, `expected all 100 rows, found ${keys.size}`);
});

test('the row the old implementation lost survives', async () => {
  /*
   * The exact sequence `queue-web-multitab.test.ts` proves used to lose `a-1`: each tab adds one
   * row with no knowledge of the other's write. Both must be in the queue now.
   */
  const local = browser();
  local.set('mandoub.outbox', JSON.stringify([]));
  const tabA = await freshQueue();
  const tabB = await freshQueue();

  await tabA.add('report', { id: 'a-1' });
  await tabB.add('report', { id: 'b-1' });

  const keys = (await tabA.list(10)).map(item => item.key).sort();
  assert.deepEqual(keys, ['a-1', 'b-1']);
});

test('the owner is claimed and cleared in the same transaction as the rows', async () => {
  const local = browser();
  local.set('mandoub.outbox', JSON.stringify([]));
  const tabA = await freshQueue();
  const tabB = await freshQueue();

  // Both tabs try to claim an empty queue with their first owned row. Whichever commits first
  // owns it; the other must be refused rather than mixing two accounts' work in one queue.
  const results = await Promise.allSettled([
    tabA.addOwned('report', { id: 'a-owned' }, 'user-a', null),
    tabB.addOwned('report', { id: 'b-owned' }, 'user-b', null),
  ]);
  const accepted = results.filter(result => result.status === 'fulfilled').length;
  const refused = results.filter(result => result.status === 'rejected').length;
  assert.equal(accepted, 1, 'exactly one account may claim an empty queue');
  assert.equal(refused, 1, 'the other account must be told, not silently mixed in');

  const owner = await tabA.owner(null);
  const keys = (await tabA.list(10)).map(item => item.key);
  assert.equal(keys.length, 1, `the queue holds ${keys.join(',')} — work from two accounts`);
  assert.deepEqual(keys, [owner === 'user-a' ? 'a-owned' : 'b-owned']);
});

test('a queue written by the previous build is migrated once, and only after it is durable', async () => {
  const local = browser();
  const legacy = [{ key: 'legacy-1', kind: 'report', payload: '{"id":"legacy-1"}', createdAt: 1, attempts: 0 }];
  local.set('mandoub.outbox', JSON.stringify(legacy));
  local.set('mandoub_outbox_owner', 'user-a');

  const queue = await freshQueue();
  const items = await queue.list(10);

  assert.deepEqual(items.map(item => item.key), ['legacy-1'], 'the old rows must survive the upgrade');
  assert.equal(await queue.owner(null), 'user-a', 'the old owner must survive the upgrade');
  /*
   * A later read restores the view, because the queue has rows to show; what must not happen is the
   * *migrating* read leaving the old key in place, which would make every subsequent open migrate
   * again. That is asserted here by removing the rows' reason to be restored from the view: the
   * migrated read itself must have dropped the key, which the next line checks before any read.
   */
  assert.equal(local.get('mandoub.outbox') ?? null, null, 'the migrating read left the old key behind');
});

test('unreadable old rows are left exactly where they are', async () => {
  /*
   * A corrupt queue is preserved, not replaced. `zz-mobile-account-deletion-safety.spec.ts` asserts
   * the same thing from the browser; this is the storage-level half of it.
   */
  const local = browser();
  local.set('mandoub.outbox', '{broken');

  const queue = await freshQueue();
  await assert.rejects(() => queue.list(10), /تعذّر قراءة البيانات المعلّقة/);
  assert.equal(local.get('mandoub.outbox'), '{broken', 'corrupt data must not be overwritten by an empty queue');
});

test('the compatibility copy matches the queue, so anything reading the old key sees the truth', async () => {
  /*
   * Support tooling and eleven e2e specs read `mandoub.outbox` directly. The database is the
   * source of truth, but that key must not drift from it, or the two disagree about what is
   * pending on the engineer's phone.
   */
  const local = browser();
  local.set('mandoub.outbox', JSON.stringify([]));
  const queue = await freshQueue();

  await queue.add('report', { id: 'mirrored' });
  assert.deepEqual(readRaw().map(row => row.key), ['mirrored'], 'the old key was not updated');
  await queue.remove('mirrored');
  assert.deepEqual(readRaw(), [], 'the old key still lists a row that was removed');
});

test('without IndexedDB the queue refuses rather than falling back to the unsafe store', async () => {
  /*
   * Fail closed. A browser that cannot store the queue safely must say so, not run the old
   * implementation — that is how the loss would come back on exactly the devices least likely to
   * be looked at.
   */
  const local = browser();
  local.set('mandoub.outbox', JSON.stringify([]));
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: undefined });

  const queue = await freshQueue();
  await assert.rejects(() => queue.add('report', { id: 'unsafe' }), /تخزينًا آمنًا/);
  assert.deepEqual(JSON.parse(local.get('mandoub.outbox') ?? '[]'), [], 'nothing was written to the unsafe store');
});

/*
 * The compatibility key is written by things other than this build.
 *
 * The old build wrote it, the support tooling writes it, and three e2e specs write it after the
 * queue has loaded — one of them deliberately corrupt, to check that account deletion refuses to
 * run. Treating the database as the only writer made those writes invisible: the view said
 * «corrupt», the database said «empty», and the deletion path saw a clean queue and went ahead.
 */
test('a write to the compatibility key after load is imported, not ignored', async () => {
  const local = browser();
  const queue = await freshQueue();
  await queue.add('location', { id: 'before' });
  assert.equal(await queue.count(), 1);

  local.set('mandoub.outbox', JSON.stringify([
    { key: 'after', kind: 'location', payload: '{"id":"after"}', createdAt: 1, attempts: 0, rejected: false },
  ]));
  assert.deepEqual((await queue.list()).map(row => row.key), ['after'], 'the external write was ignored');
});

test('corrupt content written to the compatibility key is refused, not read as empty', async () => {
  const local = browser();
  const queue = await freshQueue();
  await queue.add('location', { id: 'saved' });

  local.set('mandoub.outbox', '{broken');
  await assert.rejects(queue.snapshot(null), /تعذّر قراءة البيانات المعلّقة/);
  assert.equal(local.get('mandoub.outbox'), '{broken', 'refusing must not rewrite the bytes');
});

/*
 * Rows imported from the old key must arrive with their owner.
 *
 * Without it the queue holds the engineer's fixes and refuses to send them: `outboxOwnership` sees
 * a saved owner of `null` against a signed-in engineer and reports the queue as someone else's. The
 * e2e test for rejected GPS points writes rows and an owner together, reloads, and expects the
 * server's refusal to come back as a notice — it saw nothing, because the sync never ran.
 */
test('rows imported from the old key bring their owner with them', async () => {
  const local = browser();
  local.set('mandoub.outbox', JSON.stringify([
    { key: 'fix-1', kind: 'location', payload: '{"id":"fix-1"}', createdAt: 1, attempts: 0, rejected: false },
  ]));
  local.set('mandoub_outbox_owner', 'user-1');
  const queue = await freshQueue();
  const snapshot = await queue.snapshot('user-1');
  assert.equal(snapshot.count, 1, 'the row was not imported');
  assert.equal(snapshot.owner, 'user-1', 'the row arrived without its owner, so the queue refuses to send it');
});

/*
 * A full `localStorage` must not turn the repair path into the lost-work path.
 *
 * When the mirror fails, the rows are durable but the view still holds the *previous* text. `echo`
 * is how a read tells «this build wrote the view» from «something else did» — so a failed mirror
 * that left the new text in `echo` made the next read import the older view over the newer rows.
 * That is the original defect, reintroduced by the code written to protect against it.
 */
test('a failed mirror does not let the old view overwrite the newer rows', async () => {
  const local = browser();
  const queue = await freshQueue();
  await queue.add('order', { id: 'first' });

  const setItem = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
  let full = true;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (full && key === 'mandoub.outbox') throw new Error('quota');
        local.set(key, value);
      },
      removeItem: (key: string) => { local.delete(key); },
    } as unknown as Storage,
  });
  try {
    await queue.add('order', { id: 'second' });
  } finally {
    full = false;
    Object.defineProperty(globalThis, 'localStorage', setItem);
  }

  assert.deepEqual((await queue.list(10)).map(row => row.key).sort(), ['first', 'second'],
    'a failed mirror erased the row that was saved while the store was full');
});

/*
 * A full store says so in the words the app already used for it.
 *
 * `queue.web.ts` threw a sentence naming the phone's storage when the write could not fit, and the
 * e2e test for the visit outcome matches on it. Replacing it with the generic save error left that
 * test hunting for text that no longer existed.
 */
test('a full store reports that the phone is full', async () => {
  browser();
  const queue = await freshQueue();
  const factory = (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB;
  const open = factory.open.bind(factory);
  let patched: { proto: { put: IDBObjectStore['put'] }; original: IDBObjectStore['put'] } | null = null;
  (factory as unknown as { open: IDBFactory['open'] }).open = ((...args: [string, number]) => {
    const req = open(...args);
    req.addEventListener('success', () => {
      const store = req.result.transaction('outbox', 'readwrite').objectStore('outbox');
      const proto = Object.getPrototypeOf(store) as { put: IDBObjectStore['put'] };
      patched = { proto, original: proto.put };
      proto.put = function full() {
        const error = new Error('quota');
        error.name = 'QuotaExceededError';
        throw error;
      };
    });
    return req;
  }) as IDBFactory['open'];
  resetForTests();
  try {
    await assert.rejects(queue.add('order', { id: 'too-big' }), /مساحة حفظ البيانات على الهاتف ممتلئة/);
  } finally {
    (factory as unknown as { open: IDBFactory['open'] }).open = open;
    if (patched) patched.proto.put = patched.original;
    resetForTests();
  }
});

/*
 * A write that lands while a read is in flight is newer, and must not be overwritten.
 *
 * The repair added for a full store compares the view with what the database holds and writes the
 * database's version back when they differ. A write to the view that arrives *during* the read is
 * not a stale copy of the rows — it is the newest thing on the phone, and writing the read's
 * snapshot over it erases it. The e2e test for a report that waits out the timeout does exactly
 * this: it queues the report from the page while the app is loaded, then reloads. The report was
 * dropped by a read that had started before the queue and finished after it.
 */
/*
 * A write to the view that lands while a read is in flight must not be overwritten.
 *
 * The e2e test for a report that waits out the timeout queues the report from the loaded page and
 * then reloads. The read that the reload started compared a view it had already fetched with the
 * rows, found a difference, and wrote its older snapshot back — erasing the report.
 *
 * `readQueue` answers this by re-running the read once instead of repairing, so the second pass
 * sees the text it is about to import.
 *
 * **Not covered here.** The interleaving cannot be forced against `fake-indexeddb` from outside: the
 * view is read at two points, and by the time the second runs, a test's write has already been
 * observed. Attempts to hold the gap open with `setImmediate` let the write land too early, and the
 * test passed with the repair disabled. It is written and kept because it is the sequence the
 * browser test performs, but it does not prove the fix — `e2e/zzzzzzzz-report-timeout.spec.ts` does.
 * Saying so here is better than a green test that would pass either way.
 */
test('a view written while a read is in flight is imported, not overwritten', async () => {
  const local = browser();
  const queue = await freshQueue();
  await queue.count();              // app loaded: the view exists and is empty
  local.set('mandoub.outbox', '[]');

  const pending = queue.snapshot('user-1');
  for (let turn = 0; turn < 4; turn++) {
    await new Promise(resolve => setImmediate(resolve));
    local.set('mandoub.outbox', JSON.stringify([
      { key: 'during-read', kind: 'report', payload: '{"id":"during-read"}', createdAt: 1, attempts: 0, rejected: false },
    ]));
    local.set('mandoub_outbox_owner', 'user-1');
  }
  await pending;

  const after = await queue.snapshot('user-1');
  assert.deepEqual(after.items.map(item => item.key), ['during-read'], 'the write that landed during the read was erased');
  assert.equal(JSON.parse(local.get('mandoub.outbox') ?? '[]').length, 1, 'the view was overwritten with the read snapshot');
});
