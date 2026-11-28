import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';

const TOKEN_KEY = 'mandoub_token';
const CONSENT_KEY = 'mandoub_consent_at';
const SHIFT_KEY = 'mandoub_active_shift';
const OUTBOX_OWNER_KEY = 'mandoub_outbox_owner';
const ACTIVE_USER_KEY = 'mandoub_active_user';
const GPS_SAVE_WARNING_KEY = 'mandoub_gps_save_warning';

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
 * Removes everything this device keeps about the signed-in engineer: token, consent stamp and
 * the active shift. Used by logout and by account deletion (the store-mandated path).
 */
export async function clearDeviceData(): Promise<void> {
  await Promise.all([setActiveShift(null), setConsentAt(null), setActiveUserId(null)]);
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
