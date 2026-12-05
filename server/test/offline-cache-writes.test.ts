import assert from 'node:assert/strict';
import test from 'node:test';
import { cachePrefix, readCache, SECTION_SPLIT_MARK, writeCache } from '../../mobile/src/fieldCacheStore.js';
import type { KeyValue } from '../../mobile/src/fieldCacheStore.js';

/*
 * The offline cache lives in SecureStore, where every read and every write is a separate call into
 * the Keystore/Keychain. It used to be split into 1500-byte chunks and rewritten whole: refreshing
 * the visit list read every chunk, wrote every chunk, then wrote the count twice. A cache of a few
 * hundred kilobytes was several hundred encrypted operations for one refresh, and the app refreshes
 * while it is open, several times a minute.
 *
 * The fix is not a faster store, it is writing only what changed. This counts the operations, so the
 * saving is measured rather than inferred from the shape of the code.
 */
class CountingStore implements KeyValue {
  map = new Map<string, string>();
  writes: string[] = [];
  reads = 0;
  async get(key: string) { this.reads += 1; return this.map.get(key) ?? null; }
  async set(key: string, value: string | null) {
    this.writes.push(key);
    if (value === null) this.map.delete(key); else this.map.set(key, value);
  }
}

const customers = Array.from({ length: 300 }, (_, index) => ({ id: `c${index}`, name: `عميل رقم ${index}`, phone: '01000000000' }));
const products = Array.from({ length: 200 }, (_, index) => ({ id: `p${index}`, name: `منتج رقم ${index}`, price: 1000 }));

test('refreshing one section writes only that section', async () => {
  const store = new CountingStore();
  const userId = 'cache-user';
  await writeCache(store, userId, { summary: null, visits: [], customers, products });
  assert.ok(store.writes.length > 0, 'the first write stores the cache');

  store.writes = [];
  await writeCache(store, userId, { summary: null, visits: [{ id: 'v1' }], customers, products });
  /*
   * «Only that section» is about the *lists*, which are the expensive values — the customer book and
   * the catalogue. The save time is a small stamp that rides along with a write that happened anyway,
   * and the version marker is written once; neither carries list data, so neither counts here. What
   * must not appear is another section.
   */
  const touched = store.writes.filter(key => !key.endsWith('_version') && !key.endsWith('_savedAt'));
  assert.deepEqual(touched, [`${cachePrefix(userId)}_visits`], `a one-section refresh wrote: ${touched.join(', ')}`);

  // The cache still reads back whole, including the sections that were not rewritten.
  const cache = await readCache(store, userId);
  assert.ok(cache, 'the cache is readable');
  assert.equal((cache!.customers as unknown[]).length, 300);
  assert.equal((cache!.products as unknown[]).length, 200);
  assert.equal((cache!.visits as unknown[]).length, 1);
});

test('a refresh with no changes writes nothing at all', async () => {
  const store = new CountingStore();
  const userId = 'cache-user-2';
  await writeCache(store, userId, { summary: null, visits: [], customers, products });
  store.writes = [];
  await writeCache(store, userId, { summary: null, visits: [], customers, products });
  assert.deepEqual(store.writes, [], `an unchanged refresh wrote: ${store.writes.join(', ')}`);
});

test('a section too large for one value is split, and reads back whole', async () => {
  const store = new CountingStore();
  const userId = 'cache-user-3';
  // Well past 1500 bytes: the split path is the exception, but it must still round-trip.
  await writeCache(store, userId, { summary: null, visits: [], customers, products });
  const head = store.map.get(`${cachePrefix(userId)}_customers`)!;
  assert.ok(head.startsWith(SECTION_SPLIT_MARK), 'the customer book is stored as marked pieces');
  const cache = await readCache(store, userId);
  assert.deepEqual((cache!.customers as unknown[]).length, 300);
});

test('a half-written cache is read as absent, not as half-true', async () => {
  const store = new CountingStore();
  const userId = 'cache-user-4';
  await writeCache(store, userId, { summary: null, visits: [], customers, products });
  // The version marker is written last and removed first: without it nothing is trusted.
  store.map.delete(`${cachePrefix(userId)}_version`);
  assert.equal(await readCache(store, userId), null);
});
