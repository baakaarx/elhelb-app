import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { CACHE_SAVED_AT_KEY, cachePrefix, FIELD_CACHE_SECTIONS, readCache, SECTION_SPLIT_MARK, writeCache } from './fieldCacheStore';
import type { KeyValue } from './fieldCacheStore';
import type { Customer, Product, RepSummary, User, Visit } from './types';
import { canUseOfflineSession, isOfflineSessionExpired } from './offlineSessionPolicy';
import { getBootInfo } from '../modules/offline-boot-identity';

const TOKEN_KEY = 'mandoub_token';
const CONSENT_KEY = 'mandoub_consent_at';
const SHIFT_KEY = 'mandoub_active_shift';
const TRACKING_BINDING_KEY = 'mandoub_tracking_binding_v1';
const OUTBOX_OWNER_KEY = 'mandoub_outbox_owner';
const ACTIVE_USER_KEY = 'mandoub_active_user';
const GPS_SAVE_WARNING_KEY = 'mandoub_gps_save_warning';
const OFFLINE_SESSION_KEY = 'mandoub_offline_session_v1';
const OFFLINE_CACHE_PREFIX = 'mandoub_field_cache_v1';

// SecureStore has no web implementation; the packaged web build uses localStorage.
const web = Platform.OS === 'web' && typeof localStorage !== 'undefined';

// Serialize native SecureStore read/compare/delete against a new login in this runtime.
// On web the actual compare-and-delete is synchronous, including across tabs.
let tokenOperations: Promise<void> = Promise.resolve();
function tokenOperation<T>(operation: () => Promise<T>): Promise<T> {
  const next = tokenOperations.then(operation);
  tokenOperations = next.then(() => undefined, () => undefined);
  return next;
}
export function getToken(): Promise<string | null> {
  return tokenOperation(async () => {
    try { return web ? localStorage.getItem(TOKEN_KEY) : await SecureStore.getItemAsync(TOKEN_KEY); }
    catch { return null; }
  });
}
export function setToken(token: string | null): Promise<void> {
  return tokenOperation(async () => {
    try {
      if (web) { if (token) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY); return; }
      if (token) await SecureStore.setItemAsync(TOKEN_KEY, token);
      else await SecureStore.deleteItemAsync(TOKEN_KEY);
    } catch { /* a lost session is recoverable by signing in again */ }
  });
}
/** Do not erase a newer session installed by another browser tab or a later local login. */
export function clearTokenIfMatches(expected: string | null): Promise<void> {
  return tokenOperation(async () => {
    try {
      if (web) { if (localStorage.getItem(TOKEN_KEY) === expected) localStorage.removeItem(TOKEN_KEY); return; }
      if (await SecureStore.getItemAsync(TOKEN_KEY) === expected) await SecureStore.deleteItemAsync(TOKEN_KEY);
    } catch { /* identity cleanup is best effort */ }
  });
}
export async function getConsentAt(): Promise<number | null> {
  try {
    const raw = web ? localStorage.getItem(CONSENT_KEY) : await SecureStore.getItemAsync(CONSENT_KEY);
    return raw ? Number(raw) : null;
  } catch { return null; }
}
export async function setConsentAt(value: number | null): Promise<void> {
  try {
    if (web) { if (value === null) localStorage.removeItem(CONSENT_KEY); else localStorage.setItem(CONSENT_KEY, String(value)); return; }
    if (value === null) await SecureStore.deleteItemAsync(CONSENT_KEY);
    else await SecureStore.setItemAsync(CONSENT_KEY, String(value));
  } catch { /* non-fatal */ }
}

async function getPrivateString(key: string): Promise<string | null> {
  try { return web ? (key === ACTIVE_USER_KEY ? sessionStorage.getItem(key) : localStorage.getItem(key)) : await SecureStore.getItemAsync(key); }
  catch { return null; }
}
async function setPrivateString(key: string, value: string | null): Promise<void> {
  try {
    if (web) { const storage = key === ACTIVE_USER_KEY ? sessionStorage : localStorage; if (value === null) storage.removeItem(key); else storage.setItem(key, value); return; }
    if (value === null) await SecureStore.deleteItemAsync(key);
    else await SecureStore.setItemAsync(key, value);
  } catch { /* local identity hints are recoverable by signing in again */ }
}

export interface OfflineSession {
  version: 2;
  token: string;
  expiresAt: number;
  bootId: string | null;
  expiresAtMonotonicMs: number | null;
  user: User;
}

export interface OfflineFieldCache {
  version: 1;
  userId: string;
  savedAt: number;
  summary: RepSummary | null;
  visits: Visit[];
  customers: Customer[];
  products: Product[];
}

function offlineStorage(): Storage | null {
  if (Platform.OS !== 'web') return null;
  return typeof sessionStorage === 'undefined' ? null : sessionStorage;
}
async function getOfflineValue(key: string): Promise<string | null> {
  const storage = offlineStorage();
  return storage ? storage.getItem(key) : SecureStore.getItemAsync(key);
}
async function setOfflineValue(key: string, value: string | null): Promise<void> {
  const storage = offlineStorage();
  if (storage) {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
    return;
  }
  if (value === null) await SecureStore.deleteItemAsync(key);
  else await SecureStore.setItemAsync(key, value);
}

export async function getOfflineSession(expectedToken?: string): Promise<OfflineSession | null> {
  try {
    const raw = await getOfflineValue(OFFLINE_SESSION_KEY);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const session = value as Record<string, unknown>;
    if ((session.version !== 1 && session.version !== 2) || typeof session.token !== 'string' || !session.token
      || !Number.isSafeInteger(session.expiresAt) || !session.user || typeof session.user !== 'object'
      || typeof (session.user as Partial<User>).id !== 'string') return null;
    if (expectedToken !== undefined && session.token !== expectedToken) return null;
    const base = { token: session.token, expiresAt: session.expiresAt as number, user: session.user as User };
    if (session.version === 1) {
      return { ...base, version: 2, bootId: null, expiresAtMonotonicMs: null };
    }
    if ((session.bootId !== null && typeof session.bootId !== 'string')
      || (session.expiresAtMonotonicMs !== null && !Number.isSafeInteger(session.expiresAtMonotonicMs))) return null;
    return {
      ...base,
      version: 2,
      bootId: session.bootId as string | null,
      expiresAtMonotonicMs: session.expiresAtMonotonicMs as number | null,
    };
  } catch { return null; }
}

export async function hasActiveOfflineSession(userId: string): Promise<boolean> {
  const token = await getToken();
  const session = token ? await getOfflineSession(token) : null;
  return !!session && session.user.id === userId && canUseOfflineSession(session, token, getBootInfo());
}

/** Headless location tasks use this to stop persisting fixes after their owning session expires. */
export async function lockExpiredDeviceSession(userId: string): Promise<boolean> {
  if (await getActiveUserId() !== userId || await hasActiveOfflineSession(userId)) return false;
  const session = await getOfflineSession();
  if (session?.user.id === userId && isOfflineSessionExpired(session, getBootInfo())) {
    await clearOfflineSession(userId, session.token);
  }
  await Promise.all([setTrackingBinding(null), setActiveShift(null), setActiveUserId(null)]);
  return true;
}

export async function saveOfflineSession(user: User, token: string, expiresAt: number, remainingMs?: number): Promise<void> {
  if (!token || !Number.isSafeInteger(expiresAt)) {
    throw new Error('تعذر حفظ مدة الجلسة الآمنة على الجهاز.');
  }
  const bootInfo = getBootInfo();
  const validRemainingMs = Number.isSafeInteger(remainingMs) && remainingMs! > 0 ? remainingMs! : null;
  await setOfflineValue(OFFLINE_SESSION_KEY, JSON.stringify({
    version: 2,
    token,
    expiresAt,
    bootId: bootInfo && validRemainingMs !== null ? bootInfo.id : null,
    expiresAtMonotonicMs: bootInfo && validRemainingMs !== null ? bootInfo.elapsedMs + validRemainingMs : null,
    user,
  } satisfies OfflineSession));
}

export async function updateOfflineSessionExpiry(token: string, expiresAt: number, remainingMs: number): Promise<void> {
  if (!Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(remainingMs) || remainingMs <= 0) return;
  const session = await getOfflineSession(token);
  if (!session) return;
  const bootInfo = getBootInfo();
  await setOfflineValue(OFFLINE_SESSION_KEY, JSON.stringify({
    ...session,
    version: 2,
    expiresAt,
    bootId: bootInfo?.id ?? null,
    expiresAtMonotonicMs: bootInfo ? bootInfo.elapsedMs + remainingMs : null,
  }));
}

export async function updateOfflineSessionUser(token: string, user: User): Promise<void> {
  const session = await getOfflineSession(token);
  if (session) await setOfflineValue(OFFLINE_SESSION_KEY, JSON.stringify({ ...session, user }));
}

let fieldCacheOperations: Promise<void> = Promise.resolve();
function queueFieldCacheOperation<T>(operation: () => Promise<T>): Promise<T> {
  const next = fieldCacheOperations.then(operation);
  fieldCacheOperations = next.then(() => undefined, () => undefined);
  return next;
}

/**
 * The offline cache is stored as one record per section, not as megabytes of 1500-byte chunks.
 *
 * SecureStore is a Keystore/Keychain call per item, and the cache used to be split into 1500-byte
 * chunks — so a cache of a few hundred kilobytes was a few hundred separate encrypted writes on
 * every refresh, each one crossing into the OS. `updateOfflineFieldCache` read every chunk and wrote
 * every chunk back, several times a minute while the app was open, to change a list or two.
 *
 * The limit it was working around is real (a single SecureStore value is bounded), but the answer is
 * not to write the whole cache in pieces: it is to write the section that changed. Each section now
 * lives under its own key, only sections whose content differs are written, and a section is split
 * only if it is genuinely larger than one value can hold. A refresh that changes the visit list no
 * longer rewrites the customer book and the product catalogue with it.
 */
async function readFieldCache(userId: string): Promise<OfflineFieldCache | null> {
  const value = await readCache(offlineKeyValue(), userId);
  if (!value) return null;
  const cache = { version: 1, userId, savedAt: 0, ...value } as Partial<OfflineFieldCache>;
  // `savedAt` now comes back from its own key; zero still means «the age is not known» for a cache
  // written by an older build, and the screens say so instead of printing 1970.
  // The shape check is the same as before: a cache is only used if it has the lists the screens read.
  if (cache.version !== 1 || cache.userId !== userId || !Array.isArray(cache.visits)
    || !Array.isArray(cache.customers) || !Array.isArray(cache.products)) return null;
  return cache as OfflineFieldCache;
}

async function writeFieldCache(cache: OfflineFieldCache): Promise<void> {
  await writeCache(offlineKeyValue(), cache.userId, cache as unknown as Record<string, unknown>);
}

/**
 * The cache layout works against this, not against SecureStore directly, so the number of
 * Keystore operations a refresh costs is decided in one testable place (`fieldCacheStore`).
 */
function offlineKeyValue(): KeyValue {
  return { get: getOfflineValue, set: setOfflineValue };
}

export async function getOfflineFieldCache(userId: string): Promise<OfflineFieldCache | null> {
  return queueFieldCacheOperation(async () => {
    const token = await getToken();
    const session = token ? await getOfflineSession(token) : null;
    if (!session || !canUseOfflineSession(session, token, getBootInfo()) || session.user.id !== userId) return null;
    return readFieldCache(userId);
  });
}

export async function updateOfflineFieldCache(userId: string, patch: Partial<Omit<OfflineFieldCache, 'version' | 'userId' | 'savedAt'>>): Promise<void> {
  await queueFieldCacheOperation(async () => {
    const token = await getToken();
    const session = token ? await getOfflineSession(token) : null;
    if (!session || !canUseOfflineSession(session, token, getBootInfo()) || session.user.id !== userId) return;
    const previous = await readFieldCache(userId);
    await writeFieldCache({
      version: 1,
      userId,
      savedAt: Date.now(),
      summary: previous?.summary ?? null,
      visits: previous?.visits ?? [],
      customers: previous?.customers ?? [],
      products: previous?.products ?? [],
      ...patch,
    });
  });
}

/**
 * Erases the cache completely, in the shape it is actually stored.
 *
 * This has to know every key the writer can produce, and the two used to disagree: the cache is now
 * one key per section, plus a piece key for a section that had to be split, plus the version marker.
 * Missing the version marker would have left a cache that still reads as present, and missing the
 * piece keys would have left a customer book on the device after the account was signed out.
 */
async function clearFieldCache(userId: string): Promise<void> {
  const prefix = cachePrefix(userId);
  for (const section of FIELD_CACHE_SECTIONS) {
    const key = `${prefix}_${section}`;
    const head = await getOfflineValue(key);
    if (head && head.startsWith(SECTION_SPLIT_MARK)) {
      const count = Number(head.slice(SECTION_SPLIT_MARK.length));
      if (Number.isSafeInteger(count) && count > 0 && count <= 10000) {
        for (let index = 0; index < count; index++) await setOfflineValue(`${key}_${index}`, null);
      }
    }
    await setOfflineValue(key, null);
  }
  await setOfflineValue(`${prefix}_${CACHE_SAVED_AT_KEY}`, null);
  await setOfflineValue(`${prefix}_version`, null);
}

export async function clearOfflineSession(userId?: string, expectedToken?: string): Promise<void> {
  await queueFieldCacheOperation(async () => {
    const session = await getOfflineSession(expectedToken);
    if (!session || (userId && session.user.id !== userId)) return;
    await clearFieldCache(session.user.id);
    await setOfflineValue(OFFLINE_SESSION_KEY, null);
  });
}

/** Account whose unsent work is currently stored in the shared on-device outbox. */
export const getOutboxOwner = () => getPrivateString(OUTBOX_OWNER_KEY);
export const setOutboxOwner = (userId: string | null) => setPrivateString(OUTBOX_OWNER_KEY, userId);
/** Current authenticated account, also read by a headless background location task. */
export const getActiveUserId = () => getPrivateString(ACTIVE_USER_KEY);
export const setActiveUserId = (userId: string | null) => setPrivateString(ACTIVE_USER_KEY, userId);
/** A save failure means some fixes may be missing; keep the warning until the user acknowledges it. */
export const getGpsSaveWarning = () => getPrivateString(GPS_SAVE_WARNING_KEY);
export const setGpsSaveWarning = (value: string | null) => setPrivateString(GPS_SAVE_WARNING_KEY, value);

/**
 * Clears the tracking state that survives a sign-out: the shift binding, the active shift, the
 * consent stamp and the active user id.
 *
 * It does **not** clear the token, and the comment that said it did was wrong. Sign-out and expiry
 * clear the session separately — `clearCurrentSession` and `logout` both run before this — so the
 * token is already gone by the time this is called, and clearing it here as well would be a second
 * owner of the same secret. Naming it in this comment was how a later reader would conclude that
 * removing the call would leave a token behind, which is the opposite of true.
 */
export async function clearDeviceData(): Promise<void> {
  await Promise.all([setTrackingBinding(null).catch(() => undefined), setActiveShift(null), setConsentAt(null), setActiveUserId(null)]);
}

export async function getActiveShift(): Promise<string | null> {
  try { return web ? sessionStorage.getItem(SHIFT_KEY) : await SecureStore.getItemAsync(SHIFT_KEY); }
  catch { return null; }
}
export async function setActiveShift(id: string | null): Promise<void> {
  try {
    if (web) { if (id) sessionStorage.setItem(SHIFT_KEY, id); else sessionStorage.removeItem(SHIFT_KEY); return; }
    if (id) await SecureStore.setItemAsync(SHIFT_KEY, id);
    else await SecureStore.deleteItemAsync(SHIFT_KEY);
  } catch { /* non-fatal */ }
}

/** A single stored record binds a shift to its owner even across headless task invocations.
 * Undefined means the device predates this record; null means explicitly stopped or unreadable.
 * Keep the old shift key as well so old installations/downgrades are not rewritten destructively.
 */
export type TrackingBinding = { shiftId: string; ownerId: string };
export async function getTrackingBinding(): Promise<TrackingBinding | null | undefined> {
  try {
    const raw = web ? sessionStorage.getItem(TRACKING_BINDING_KEY) : await SecureStore.getItemAsync(TRACKING_BINDING_KEY);
    if (raw === null) return undefined;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    if (record.version !== 1 || typeof record.shiftId !== 'string' || !record.shiftId || typeof record.ownerId !== 'string' || !record.ownerId) return null;
    return { shiftId: record.shiftId, ownerId: record.ownerId };
  } catch { return null; }
}
export async function setTrackingBinding(binding: TrackingBinding | null): Promise<void> {
  const value = JSON.stringify(binding ? { version: 1, ...binding } : { version: 1, stopped: true });
  // Failure must be visible to the tracking starter; silently continuing could use a stale owner.
  if (web) sessionStorage.setItem(TRACKING_BINDING_KEY, value);
  else await SecureStore.setItemAsync(TRACKING_BINDING_KEY, value);
}
