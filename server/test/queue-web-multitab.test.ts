import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * Two browser tabs, one outbox: a write is lost, and it is not the lock's fault.
 *
 * `e2e/outbox-lock.spec.ts` has failed on CI for months with one signature — a tab is told its row
 * was saved, and the row is not in storage it reads back seconds later. It was written off as a
 * Playwright/Chromium propagation quirk, because a probe with two real tabs saw all 100 rows in
 * both. This file reproduces the loss deterministically, against the real `queue.web.ts`, to
 * settle which it is.
 *
 * What the platform guarantees, and what it does not:
 *
 *   - Web Locks gives mutual exclusion across tabs. That part works, and the queue relies on it.
 *   - `localStorage` does **not** become coherent inside that lock. Chromium keeps a per-renderer
 *     cache of the storage area; a write from another renderer arrives as a separate notification
 *     with no ordering relative to the lock release, and the HTML standard calls storage racy
 *     across processes. Two tabs in different renderers can therefore both hold the lock in turn
 *     and still read different values for the same key.
 *
 * The queue is read-modify-write of one array key. When the second tab reads a value that predates
 * the first tab's append, it writes back an array without that row: a saved row disappears, and it
 * stays gone. That is the CI signature exactly, and it is data loss — the row is a field report or
 * a GPS fix that the engineer was told was safe on the phone.
 *
 * The model below is the smallest faithful one: each tab has its own cache, `setItem` writes
 * through to the one real store and updates only the writing tab's cache, and the other tab's
 * cache moves when the storage event arrives — which the test controls, because that is precisely
 * the delivery the platform does not order. Nothing else is simulated; the queue code is the
 * shipped module.
 */

type Stored = Map<string, string>;
/** One browser's storage area, and the per-renderer caches that look at it. */
const store: Stored = new Map();
const caches = new Map<string, Map<string, string>>();

function tab(name: string) {
  const cache = new Map<string, string>();
  caches.set(name, cache);
  return {
    name,
    storage: {
      getItem: (key: string) => cache.get(key) ?? null,
      setItem: (key: string, value: string) => { cache.set(key, value); store.set(key, value); },
      removeItem: (key: string) => { cache.delete(key); store.delete(key); },
      clear: () => { cache.clear(); store.clear(); },
      key: () => null,
      length: 0,
    } as unknown as Storage,
    /** The storage event arriving: this tab's cache finally sees another tab's write. */
    receive: (key: string) => {
      const value = store.get(key);
      if (value === undefined) cache.delete(key);
      else cache.set(key, value);
    },
  };
}

// The origin-wide lock, shared by both tabs — the part that genuinely works.
let lockTail: Promise<unknown> = Promise.resolve();
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { locks: { request: (_name: string, _options: unknown, callback: () => unknown) => {
    const next = lockTail.then(callback);
    lockTail = next.catch(() => {});
    return next;
  } } },
});

const { createQueue } = await import('../../mobile/src/queue.web.js');
const KEY = 'mandoub.outbox';

/** Run `fn` as tab `name`, with that tab's view of localStorage installed. */
async function as<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const view = caches.get(name);
  assert.ok(view, `no such tab ${name}`);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => view.get(k) ?? null, setItem: (k: string, v: string) => { view.set(k, v); store.set(k, v); }, removeItem: (k: string) => { view.delete(k); store.delete(k); }, clear: () => { view.clear(); store.clear(); }, key: () => null, length: 0 },
  });
  return fn();
}

test('two tabs that never see each other lose a saved row', async () => {
  store.clear(); caches.clear();
  const a = tab('a');
  const b = tab('b');
  void a; void b;

  // Both tabs produce a field report. Each add resolves — each tab is told the row is safe.
  await as('a', async () => { await (await createQueue()).add('report', { id: 'a-1' }); });
  await as('b', async () => { await (await createQueue()).add('report', { id: 'b-1' }); });

  // `b` wrote second and had never received `a`'s write, so it wrote back an array without it.
  const rows = JSON.parse(store.get(KEY) ?? '[]') as Array<{ key: string }>;
  const keys = rows.map(row => row.key);

  assert.deepEqual(keys, ['b-1'], `the store holds ${keys.join(',') || 'nothing'} — this is the loss`);
  assert.ok(!keys.includes('a-1'), 'a-1 was reported saved to tab a and is gone from storage');

  // No amount of waiting repairs it: the row is not in the store, and no tab will ever read it.
  a.receive(KEY); b.receive(KEY);
  const afterEvents = JSON.parse(store.get(KEY) ?? '[]') as Array<{ key: string }>;
  assert.ok(!afterEvents.some(row => row.key === 'a-1'), 'a lost row cannot be recovered by propagation');
});

test('the existing suite cannot see this, because it models one shared cache', async () => {
  /*
   * `queue-web.test.ts` stubs `localStorage` with a single `Map` that every `createQueue()` reads.
   * That model is one browser process: a write is instantly visible to «both» callers, so the
   * queue's read-modify-write is trivially correct and nineteen tests pass. It is not the model
   * the platform guarantees, and the tests that fail on CI are the ones that use two real tabs.
   *
   * This asserts the gap rather than describing it: under the single-cache model the same two
   * adds keep both rows, which is why the loss was invisible to the unit tests and visible only to
   * the browser suite — and why the browser suite was blamed for it.
   */
  store.clear(); caches.clear();
  const shared = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => shared.get(k) ?? null, setItem: (k: string, v: string) => { shared.set(k, v); }, removeItem: (k: string) => { shared.delete(k); }, clear: () => shared.clear(), key: () => null, length: 0 },
  });
  await (await createQueue()).add('report', { id: 'a-1' });
  await (await createQueue()).add('report', { id: 'b-1' });
  const keys = (JSON.parse(shared.get(KEY) ?? '[]') as Array<{ key: string }>).map(row => row.key);
  assert.deepEqual(keys, ['a-1', 'b-1'], 'the shared-cache model should keep both — that is the point');
});

test('the same interleaving under a coherent cache loses nothing', async () => {
  /*
   * The control. With a cache that is always fresh — which is what a single tab, or a browser that
   * delivers storage events before the next lock grant, would give — the identical sequence keeps
   * both rows. So the loss is the cache incoherence, not a mistake in the queue's own logic, and a
   * fix has to make the storage coherent (IndexedDB) rather than add a lock: the lock is already
   * held correctly by both writes above.
   */
  store.clear(); caches.clear();
  tab('a'); tab('b');

  await as('a', async () => { await (await createQueue()).add('report', { id: 'a-1' }); });
  caches.get('b')!.set(KEY, store.get(KEY)!); // b's cache sees a's write, as it would in one process
  await as('b', async () => { await (await createQueue()).add('report', { id: 'b-1' }); });

  const keys = (JSON.parse(store.get(KEY) ?? '[]') as Array<{ key: string }>).map(row => row.key);
  assert.deepEqual(keys, ['a-1', 'b-1'], `the coherent case lost a row too: ${keys.join(',')}`);
});
