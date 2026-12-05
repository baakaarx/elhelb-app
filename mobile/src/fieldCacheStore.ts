/**
 * The storage layout of the offline field cache, with no opinion about where the bytes live.
 *
 * It is separated from `storage.ts` for one reason: SecureStore is a Keystore/Keychain call per
 * item, and how many items a refresh touches is the whole property worth testing. That decision is
 * made here, against a key/value interface, so a test can count the writes without a device.
 *
 * Each section of the cache has its own key, and a refresh writes only the sections whose content
 * differs. A section larger than one value can hold is split, and marked so a reader can tell a
 * split section from a plain one and a half-written cache from a complete one.
 */
export const FIELD_CACHE_SECTIONS = ['summary', 'visits', 'customers', 'products'] as const;
export type FieldCacheSection = typeof FIELD_CACHE_SECTIONS[number];

/**
 * Written and read with the sections, and not one of them.
 *
 * The cache carries `savedAt` so a screen can say *how old* what it is showing is, and the field it
 * lived in was never written: the reader defaulted it to zero, so every restored cache looked like it
 * was saved in 1970 and the age was unusable. It is stored as its own value — one extra small write
 * per refresh, not a rewrite of the list that changed.
 */
export const CACHE_SAVED_AT_KEY = 'savedAt';

/** A single SecureStore value is bounded; this is the size the cache has always used. */
export const CHUNK_BYTES = 1500;
/** Prefix of the marker written in place of a split section, followed by the piece count. */
export const SECTION_SPLIT_MARK = '\u0000split:';
export const CACHE_VERSION_VALUE = 'v1';

export interface KeyValue {
  get(key: string): Promise<string | null>;
  set(key: string, value: string | null): Promise<void>;
}

/** Byte length of a UTF-8 encoding, without depending on TextEncoder being present. */
export function utf8Length(value: string): number {
  let bytes = 0;
  for (const character of value) {
    const point = character.codePointAt(0)!;
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
  }
  return bytes;
}

export function splitChunks(value: string): string[] {
  const chunks: string[] = [];
  let chunk = '', bytes = 0;
  for (const character of value) {
    const point = character.codePointAt(0)!;
    const size = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (bytes + size > CHUNK_BYTES) { chunks.push(chunk); chunk = ''; bytes = 0; }
    chunk += character;
    bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export function cachePrefix(userId: string): string {
  return `mandoub_field_cache_v1_${encodeURIComponent(userId)}`;
}

export async function readSection(store: KeyValue, prefix: string, section: string): Promise<string | null> {
  const head = await store.get(`${prefix}_${section}`);
  if (head === null) return null;
  if (!head.startsWith(SECTION_SPLIT_MARK)) return head;
  const count = Number(head.slice(SECTION_SPLIT_MARK.length));
  if (!Number.isSafeInteger(count) || count < 1 || count > 10000) return null;
  let raw = '';
  for (let index = 0; index < count; index++) {
    const piece = await store.get(`${prefix}_${section}_${index}`);
    if (piece === null) return null;
    raw += piece;
  }
  return raw;
}

async function writeSection(store: KeyValue, prefix: string, section: string, value: string): Promise<boolean> {
  const key = `${prefix}_${section}`;
  const current = await store.get(key);
  if (utf8Length(value) <= CHUNK_BYTES) {
    // The read is one call; the write it avoids is the expensive one.
    if (current === value) return false;
    await store.set(key, value);
    return true;
  }
  const chunks = splitChunks(value);
  /*
   * A split section is compared piece by piece, not by its header.
   *
   * The header only holds the piece count, so a customer book whose size happens to stay the same —
   * one customer edited, one added, one removed — looked unchanged to a header comparison and skipped
   * the write entirely. That is the dangerous direction: the cache would keep serving the old book.
   * Comparing the pieces costs one read per piece, and it only happens for a section too large to
   * store whole.
   */
  if (current === `${SECTION_SPLIT_MARK}${chunks.length}`) {
    let same = true;
    for (let index = 0; index < chunks.length && same; index++) {
      if (await store.get(`${key}_${index}`) !== chunks[index]) same = false;
    }
    if (same) return false;
  }
  await store.set(key, `${SECTION_SPLIT_MARK}${chunks.length}`);
  for (let index = 0; index < chunks.length; index++) await store.set(`${key}_${index}`, chunks[index]);
  return true;
}

/**
 * Writes the sections that changed and nothing else.
 *
 * Returns the keys it wrote, which is what the test counts. The version marker is written last, so a
 * cache interrupted mid-write is read as absent rather than as a mixture of old and new sections.
 *
 * A refresh whose *content* did not change writes nothing, including the save time: the caller stamps
 * `Date.now()` on every refresh, and taking that as a change would turn every idle refresh back into a
 * Keystore write. The save time moves only when a list actually moved.
 */
export async function writeCache(store: KeyValue, userId: string, cache: Record<string, unknown>): Promise<string[]> {
  const prefix = cachePrefix(userId);
  const written: string[] = [];
  let changed = false;
  for (const section of FIELD_CACHE_SECTIONS) {
    const value = JSON.stringify(cache[section] ?? null);
    const key = `${prefix}_${section}`;
    if (await store.get(key) === value) continue;
    /*
     * A large section is stored as a header plus pieces, so its head never equals the value and this
     * check cannot decide it — `writeSection` can, and its answer is the only one that knows whether
     * a piece actually changed. Ignoring it made every split section look dirty on every refresh.
     */
    const wrote = await writeSection(store, prefix, section, value);
    written.push(key);
    if (wrote) changed = true;
  }
  /*
   * The save time is written last, after the sections, and only when a section actually changed.
   *
   * Last, because writing it first would let a reader take a fresh timestamp beside a stale list —
   * the exact lie the cache exists to avoid. Only when something changed, because the caller stamps
   * `Date.now()` on every refresh whether or not the data moved: writing it unconditionally would
   * turn «a refresh that changed nothing» back into a Keystore write, which is the cost this whole
   * layout was built to remove.
   */
  if (changed) {
    const savedAt = typeof cache.savedAt === 'number' ? cache.savedAt : Date.now();
    if (await store.get(`${prefix}_${CACHE_SAVED_AT_KEY}`) !== String(savedAt)) {
      await store.set(`${prefix}_${CACHE_SAVED_AT_KEY}`, String(savedAt));
      written.push(`${prefix}_${CACHE_SAVED_AT_KEY}`);
    }
  }
  if (await store.get(`${prefix}_version`) !== CACHE_VERSION_VALUE) {
    await store.set(`${prefix}_version`, CACHE_VERSION_VALUE);
    written.push(`${prefix}_version`);
  }
  return written;
}

/** Reads a complete cache, or null when any section is missing (or the write never finished). */
export async function readCache(store: KeyValue, userId: string): Promise<Record<string, unknown> | null> {
  const prefix = cachePrefix(userId);
  if (await store.get(`${prefix}_version`) === null) return null;
  const result: Record<string, unknown> = {};
  for (const section of FIELD_CACHE_SECTIONS) {
    const raw = await readSection(store, prefix, section);
    if (raw === null) return null;
    try { result[section] = JSON.parse(raw); } catch { return null; }
  }
  /*
   * A cache written before this key existed has a real save time we cannot recover. Zero is honest —
   * «unknown» — and the screens treat it as unknown rather than as the beginning of time.
   */
  const savedAt = Number(await store.get(`${prefix}_${CACHE_SAVED_AT_KEY}`));
  result[CACHE_SAVED_AT_KEY] = Number.isFinite(savedAt) && savedAt > 0 ? savedAt : 0;
  return result;
}
