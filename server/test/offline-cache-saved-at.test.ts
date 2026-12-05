import assert from 'node:assert/strict';
import test from 'node:test';
import { CACHE_SAVED_AT_KEY, cachePrefix, readCache, writeCache } from '../../mobile/src/fieldCacheStore.js';
import type { KeyValue } from '../../mobile/src/fieldCacheStore.js';

/*
 * An offline cache with no age is worse than no cache.
 *
 * The field screens restore the last customer book and visit list when the network is gone — and
 * until now they restored it with `savedAt: 0`, because the save time was never one of the stored
 * sections. A list read on Monday and a list read three weeks ago were indistinguishable, so the
 * screen could not tell the engineer that what they are about to act on is old. That is the failure
 * mode that matters offline: not «the data is stale», but «nobody knew it was».
 */
class MemoryStore implements KeyValue {
  map = new Map<string, string>();
  writes: string[] = [];
  async get(key: string) { return this.map.get(key) ?? null; }
  async set(key: string, value: string | null) {
    this.writes.push(key);
    if (value === null) this.map.delete(key); else this.map.set(key, value);
  }
}

const userId = 'saved-user';
const empty = { summary: null, visits: [], customers: [], products: [] };

test('the save time survives a write and a read', async () => {
  const store = new MemoryStore();
  await writeCache(store, userId, { ...empty, savedAt: 1_700_000_000_000 });
  const cache = await readCache(store, userId);
  assert.ok(cache, 'the cache is readable');
  assert.equal(cache![CACHE_SAVED_AT_KEY], 1_700_000_000_000, 'the reader gets the time the writer stored');
});

test('a cache written by an older build reads as an unknown age, not as 1970', async () => {
  const store = new MemoryStore();
  await writeCache(store, userId, { ...empty, savedAt: 1_700_000_000_000 });
  store.map.delete(`${cachePrefix(userId)}_${CACHE_SAVED_AT_KEY}`);
  const cache = await readCache(store, userId);
  assert.ok(cache, 'a missing timestamp does not invalidate the data itself');
  assert.equal(cache![CACHE_SAVED_AT_KEY], 0, 'zero means «unknown» here');
});

test('writing the same content twice does not rewrite the timestamp', async () => {
  // The whole point of the section layout is that a refresh which changes nothing costs nothing.
  const store = new MemoryStore();
  await writeCache(store, userId, { ...empty, savedAt: 1_700_000_000_000 });
  store.writes = [];
  await writeCache(store, userId, { ...empty, savedAt: 1_700_000_000_000 });
  assert.deepEqual(store.writes.filter(key => key.endsWith(CACHE_SAVED_AT_KEY)), [],
    `an unchanged cache rewrote: ${store.writes.join(', ')}`);
});

test('the timestamp is written after the sections, so a fresh time never sits beside a stale list', async () => {
  const store = new MemoryStore();
  await writeCache(store, userId, { ...empty, savedAt: 1_700_000_000_000 });
  store.writes = [];
  await writeCache(store, userId, { ...empty, visits: [{ id: 'v1' }], savedAt: 1_700_000_060_000 });
  const stampIndex = store.writes.findIndex(key => key.endsWith(CACHE_SAVED_AT_KEY));
  const visitsIndex = store.writes.indexOf(`${cachePrefix(userId)}_visits`);
  assert.ok(stampIndex >= 0 && visitsIndex >= 0, `writes were: ${store.writes.join(', ')}`);
  assert.ok(stampIndex > visitsIndex, 'the time is stamped after the data it describes');
});

test('the age is said in words, and an unknown age is not «1970»', async () => {
  // The formatter is what the engineer actually reads. A missing time must read as «not known»,
  // never as «قبل ٥٦ سنة» — that is what a zero rendered as a date looks like.
  const { offlineCacheAgeText } = await import('../../mobile/src/format.js');
  const now = 1_700_000_000_000;
  assert.equal(offlineCacheAgeText(0, now), 'منسوخ على الهاتف بلا وقت محفوظ');
  assert.equal(offlineCacheAgeText(null, now), 'منسوخ على الهاتف بلا وقت محفوظ');
  assert.equal(offlineCacheAgeText(now - 30 * 1000, now), 'محفوظ على الهاتف الآن');
  assert.equal(offlineCacheAgeText(now - 6 * 3600 * 1000, now), 'محفوظ على الهاتف قبل 6 ساعة');
  assert.equal(offlineCacheAgeText(now - 6 * 24 * 3600 * 1000, now), 'محفوظ على الهاتف قبل 6 يوم');
});
