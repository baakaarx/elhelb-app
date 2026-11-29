import { Platform } from 'react-native';
import * as Battery from 'expo-battery';
import * as Location from 'expo-location';
import { enqueueLocation, flushOutbox } from './reports';
import { getActiveUserId, setActiveShift, setTrackingBinding } from './storage';
import { MAX_ACCURACY_M, metersBetween } from './location';
import { queueableAccuracy } from './trackingAccuracy';
import { discardCachedFixForMockLocation } from './locationCache';
import { announceMockLocation, isMockedLocation } from './locationIntegrity';
import { getDeviceId } from './device';
import { reportMockLocation } from './api';
import type { GeoPoint } from './types';

export const BACKGROUND_TASK = 'mandoub-background-location';
export const CONSENT_VERSION = '1.0';
const CHUNK_MS = 1000;
// A fix this loose is a cell-tower guess; do not invent a fresh position for it.
const MAX_POINT_ACCURACY_M = MAX_ACCURACY_M;
// While standing still the GPS jitters by a few meters, so we do not queue every fix — but a
// heartbeat still has to arrive well inside the server's staleness window (`STALE_GPS_MINUTES`,
// default 10), otherwise a stationary engineer looks like "no signal".
//
// That heartbeat only exists if the OS keeps delivering fixes while the phone is still. A
// large distance filter silences the OS completely when nobody moves, so the location requests
// below use `distanceInterval: 1` (1 meter — small enough that GPS jitter still triggers
// updates while stationary) and rely on this filter to drop the jitter.
const STANDSTILL_MS = 30000;
const STANDSTILL_METERS = 5;

type Listener = (point: GeoPoint) => void;
// All lifecycle operations share one queue: a late native start/stop must finish before the
// next session can own the watcher, storage and background service.
let lifecycleTail: Promise<void> = Promise.resolve();
function lifecycle<T>(work: () => Promise<T>): Promise<T> {
  const next = lifecycleTail.then(work);
  lifecycleTail = next.then(() => undefined, () => undefined);
  return next;
}
let subscription: Location.LocationSubscription | null = null;
let shiftStartedAt = 0;
let shiftId: string | null = null;
let shiftOwnerId: string | null = null;
let lastQueued: { lat: number; lng: number; at: number } | null = null;
let mockReportState: { shiftId: string; lastAttemptAt: number; sent: boolean } | null = null;
const listeners = new Set<Listener>();

/**
 * True when a fix at this position is worth queueing: standing still, the jitter is dropped unless
 * the last queued point is older than the heartbeat window. Callers use `queueableFix`, which adds
 * the accuracy gate on top of this.
 */
export function shouldQueueFix(lat: number, lng: number, now: number = Date.now()): boolean {
  // Delayed historical batches must not be suppressed by a newer foreground fix.
  if (lastQueued && now < lastQueued.at) return true;
  if (lastQueued && now - lastQueued.at < STANDSTILL_MS && metersBetween(lastQueued, { lat, lng }) < STANDSTILL_METERS) return false;
  lastQueued = { lat, lng, at: now };
  return true;
}

/** The foreground and background use the same acceptance rule. Weak fixes are not replaced
 * with the last coordinates: that would report an old place as a fresh location, and accuracy
 * above 120m is rejected by the API. Presence polling is separate from GPS availability. */
export function queueableFix(lat: number, lng: number, accuracy: number | null | undefined, now: number = Date.now()): { lat: number; lng: number; accuracy: number | null } | null {
  if (!queueableAccuracy(accuracy, MAX_POINT_ACCURACY_M)) return null;
  return shouldQueueFix(lat, lng, now) ? { lat, lng, accuracy: accuracy ?? null } : null;
}

function makeId(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
function randomUUID() { return makeId(); }
export { randomUUID };

export async function hasForegroundPermission(): Promise<boolean> {
  try { return (await Location.getForegroundPermissionsAsync()).status === 'granted'; }
  catch { return false; }
}

export async function hasBackgroundPermission(): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  try { return (await Location.getBackgroundPermissionsAsync()).status === 'granted'; }
  catch { return false; }
}

export async function requestPermissions(backgroundRequested = true): Promise<{ foreground: boolean; background: boolean }> {
  const foreground = await Location.requestForegroundPermissionsAsync();
  if (foreground.status !== 'granted') return { foreground: false, background: false };
  if (Platform.OS === 'web' || !backgroundRequested) return { foreground: true, background: false };
  const background = await Location.requestBackgroundPermissionsAsync();
  return { foreground: true, background: background.status === 'granted' };
}

let lastSent = 0;
let battery: number | null = null;
export async function currentBattery(): Promise<number | null> {
  try {
    const level = await Battery.getBatteryLevelAsync();
    battery = level >= 0 ? Math.round(level * 100) : null;
    return battery;
  } catch { return battery; }
}

/** True only while the OS background location task is actually running. */
export async function isBackgroundTracking(): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  return Location.hasStartedLocationUpdatesAsync(BACKGROUND_TASK).catch(() => false);
}

/**
 * Start only the OS background location task (no foreground watcher). The watchdog uses this
 * from a headless background task, where a watcher would have nothing to feed.
 */
export async function startBackgroundUpdates(): Promise<{ backgroundRunning: boolean }> {
  if (Platform.OS === 'web') return { backgroundRunning: false };
  try {
    if (!(await Location.hasStartedLocationUpdatesAsync(BACKGROUND_TASK).catch(() => false))) {
      await Location.startLocationUpdatesAsync(BACKGROUND_TASK, {
        accuracy: Location.Accuracy.High,
        timeInterval: 5000,
        distanceInterval: 1,
        deferredUpdatesInterval: 5000,
        pausesUpdatesAutomatically: false,
        showsBackgroundLocationIndicator: true,
        foregroundService: {
          notificationTitle: 'الهلب · تسجيل الموقع',
          notificationBody: 'يتم تسجيل موقعك أثناء الوردية. أوقف التتبع من التطبيق لإيقافه.',
          notificationColor: '#1f513f',
        },
      });
    }
    return { backgroundRunning: await Location.hasStartedLocationUpdatesAsync(BACKGROUND_TASK).catch(() => false) };
  } catch {
    return { backgroundRunning: false };
  }
}

export function startTracking(id: string, opts: { background: boolean; startedAt?: number; isCurrent?: () => boolean; ownerId?: string } = { background: true }): Promise<{ backgroundRunning: boolean }> {
 return lifecycle(async () => {
  const current = opts.isCurrent ?? (() => true);
  if (!current()) return { backgroundRunning: false };
  const owner = opts.ownerId ?? await getActiveUserId();
  if (!current()) return { backgroundRunning: false };
  if (!owner) throw new Error('تعذر تحديد الحساب صاحب التتبع. سجّل الدخول مرة أخرى.');
  // Publish the pair atomically before an OS task can see this tracking session.
  try { await setTrackingBinding({ shiftId: id, ownerId: owner }); }
  catch (error) {
    // A prior watcher may still be running; stop it even when storage cannot record the change.
    try { await stopTrackingInternal(); }
    catch { throw new Error('تعذر تأكيد إيقاف خدمة الموقع أو حفظ حالة الإيقاف. أوقف الموقع من إعدادات الهاتف واطلب المساعدة.'); }
    throw error;
  }
  if (!current()) { await stopTrackingInternal(); return { backgroundRunning: false }; }
  shiftId = id;
  shiftOwnerId = owner;
  shiftStartedAt = opts.startedAt ?? 0;
  lastQueued = null;
  await setActiveShift(id);
  if (!current()) { await stopTrackingInternal(); return { backgroundRunning: false }; }
  if (!subscription) {
   try {
    subscription = await Location.watchPositionAsync(
      { accuracy: Location.Accuracy.High, timeInterval: CHUNK_MS, distanceInterval: 1 },
      position => {
        if (isMockedLocation(position)) {
          discardCachedFixForMockLocation();
          announceMockLocation();
          const activeShift = shiftId;
          const now = Date.now();
          const previous = mockReportState;
          if (activeShift && (!previous || previous.shiftId !== activeShift || (!previous.sent && now - previous.lastAttemptAt >= 60000))) {
            // Retry after a minute if the phone was offline when the OS flag first appeared.
            mockReportState = { shiftId: activeShift, lastAttemptAt: now, sent: false };
            void getDeviceId().then(deviceId => reportMockLocation(activeShift, deviceId))
              .then(() => { if (mockReportState?.shiftId === activeShift) mockReportState.sent = true; })
              .catch(() => undefined);
          }
          return; // Never queue a location the operating system identifies as simulated.
        }
        if (!shiftId || !shiftOwnerId || !Number.isFinite(position.timestamp) || position.timestamp < shiftStartedAt) return;
        const { latitude, longitude, accuracy } = position.coords;
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
        if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return;
        const now = Date.now();
        // Jitter filter + accuracy gate + stillness heartbeat, in one place shared with the
        // background task. A heartbeat requires a usable actual fix.
        const fix = queueableFix(latitude, longitude, accuracy, position.timestamp || now);
        if (!fix) return;
        const point: GeoPoint = {
          id: randomUUID(), shiftId,
          lat: fix.lat, lng: fix.lng,
          accuracy: fix.accuracy,
          speed: position.coords.speed != null && position.coords.speed >= 0 && position.coords.speed <= 150 ? position.coords.speed : null,
          heading: position.coords.heading != null && position.coords.heading >= 0 && position.coords.heading < 360 ? position.coords.heading : null,
          battery,
          recordedAt: position.timestamp || now,
        };
        for (const listener of listeners) listener(point);
        const owner = shiftOwnerId;
        void enqueueLocation(point, owner).then(() => {
          if (now - lastSent > 3000) { lastSent = now; return flushOutbox(owner); }
        }).catch(() => undefined);
      },
    );
   } catch (error) {
    // We published a binding before the native call; do not leave a failed start armed.
    try { await stopTrackingInternal(); }
    catch { throw new Error('تعذر تشغيل التتبع أو تأكيد إيقاف خدمة الموقع. أوقفها من إعدادات الهاتف واطلب المساعدة.'); }
    throw error;
   }
  }
  // The foreground service is what keeps locations flowing with the screen locked. Starting it
  // can fail (permission revoked, OS refusal) — that used to be swallowed, so the engineer
  // believed tracking was on while it died the moment the phone locked. Report the truth.
  if (!current()) { await stopTrackingInternal(); return { backgroundRunning: false }; }
  const backgroundRunning = opts.background ? (await startBackgroundUpdates()).backgroundRunning : false;
  if (!current()) { await stopTrackingInternal(); return { backgroundRunning: false }; }
  return { backgroundRunning };
 });
}
async function stopTrackingInternal() {
  shiftId = null;
  shiftOwnerId = null;
  shiftStartedAt = 0;
  lastQueued = null;
  // Attempt every cleanup even if a native call fails; surface uncertainty to the caller.
  let cleanupError = false;
  try { await setTrackingBinding(null); } catch { cleanupError = true; }
  try { await setActiveShift(null); } catch { cleanupError = true; }
  try { subscription?.remove(); subscription = null; } catch { cleanupError = true; }
  if (Platform.OS !== 'web') {
    let running: boolean | null = null;
    try { running = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_TASK); } catch { /* attempt a stop when state is unknown */ }
    if (running !== false) {
      try {
        await Location.stopLocationUpdatesAsync(BACKGROUND_TASK);
        if (await Location.hasStartedLocationUpdatesAsync(BACKGROUND_TASK)) cleanupError = true;
      } catch { cleanupError = true; }
    }
  }
  if (cleanupError) throw new Error('تعذر تأكيد إيقاف خدمة الموقع أو حفظ حالة الإيقاف. أوقف الموقع من إعدادات الهاتف واطلب المساعدة.');
}
export function stopTracking(isCurrent: () => boolean = () => true): Promise<void> {
  return lifecycle(async () => { if (isCurrent()) await stopTrackingInternal(); });
}
export function onPoint(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function setBattery(value: number | null) { battery = value; }
