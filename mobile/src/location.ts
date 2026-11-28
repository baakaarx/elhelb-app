import * as Location from 'expo-location';
import { announceMockLocation, isMockedLocation, MOCK_LOCATION_MESSAGE, trustedFix, type TrustedFix } from './locationIntegrity';
import { cacheFix, clearLocationCache, discardCachedFixForMockLocation, getCachedFix, lastKnownMaxAge, freshPositionTimestamp } from './locationCache';

export type Fix = TrustedFix;
export { MOCK_LOCATION_MESSAGE, onMockLocationDetected } from './locationIntegrity';

let lastLocationIssue: 'mocked' | null = null;
/** Read and clear the last reason a location capture returned no fix. */
export function takeLocationIssue(): 'mocked' | null {
  const issue = lastLocationIssue;
  lastLocationIssue = null;
  return issue;
}
export function locationIssueMessage(): string | null {
  return takeLocationIssue() === 'mocked' ? MOCK_LOCATION_MESSAGE : null;
}

/** Anything worse than this is a cell-tower/network guess, not a usable field position. */
export const MAX_ACCURACY_M = 120;
/** A fix this precise is worth caching; a coarse one should be re-read next time. */
const CACHE_ACCURACY_M = 50;

/** Distance in meters between two coordinates (haversine). */
export function metersBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 6371008.8 * 2 * Math.atan2(Math.sqrt(Math.min(1, Math.max(0, h))), Math.sqrt(Math.max(0, 1 - h)));
}

async function ensurePermission(): Promise<boolean> {
  try {
    const current = await Location.getForegroundPermissionsAsync();
    if (current.status === 'granted') return true;
    if (!current.canAskAgain) return false;
    const asked = await Location.requestForegroundPermissionsAsync();
    return asked.status === 'granted';
  } catch { return false; }
}

/** Keep the native mock bit explicit instead of treating a rejected fix as a generic GPS timeout. */
function toFix(position: Location.LocationObject | null): Fix | null {
  if (!position) return null;
  if (isMockedLocation(position)) {
    lastLocationIssue = 'mocked';
    discardCachedFixForMockLocation();
    announceMockLocation();
    return null;
  }
  return trustedFix(position, MAX_ACCURACY_M);
}

/** Never let a stalled native call block a check-in; the caller gets null and explains it. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => null),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

/**
 * One high-accuracy position for a check-in, a shift start or a report.
 *
 * The old version asked for a "high accuracy" reading with a 12s cap and accepted whatever
 * came back, including a 500m network estimate — that is why the pin used to jump or the
 * shift refused to start. Now: ask the GPS for its best reading, reject guesses worse than
 * 120m, fall back to a recent accurate cached fix, and retry once at medium accuracy so a
 * phone indoors still returns something usable instead of hanging.
 */
export async function captureOnce(options: { maxAgeMs?: number; timeoutMs?: number } = {}): Promise<Fix | null> {
  lastLocationIssue = null;
  const maxAge = options.maxAgeMs ?? 30000;
  const cachedFix = getCachedFix(maxAge);
  if (cachedFix) return cachedFix;
  if (!(await ensurePermission())) return null;
  const budget = Math.max(4000, options.timeoutMs ?? 14000);

  const requestedAt = Date.now();
  const candidates: Array<{ fix: Fix; at: number }> = [];
  const candidate = (position: Location.LocationObject | null, age: number, earliest = 0) => {
    const fix = toFix(position);
    if (!fix || !position || !freshPositionTimestamp(position.timestamp, Date.now(), age) || position.timestamp < earliest) return null;
    return { fix, at: position.timestamp };
  };
  const currentEarliest = maxAge <= 0 ? requestedAt - 5000 : 0;
  const precisePosition = await withTimeout(Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.BestForNavigation }), budget);
  const precise = candidate(precisePosition, 30000, currentEarliest);
  if (lastLocationIssue === 'mocked') return null;
  if (precise) candidates.push(precise);
  const knownMaxAge = lastKnownMaxAge(maxAge);
  if (knownMaxAge !== null && (!precise || (precise.fix.accuracy ?? 999) > CACHE_ACCURACY_M)) {
    // Respect the caller's freshness window; maxAgeMs: 0 explicitly requests a fresh fix.
    const knownPosition = await withTimeout(
      Location.getLastKnownPositionAsync({ maxAge: knownMaxAge, requiredAccuracy: MAX_ACCURACY_M }), 3000);
    const known = candidate(knownPosition, knownMaxAge);
    if (lastLocationIssue === 'mocked') return null;
    if (known) candidates.push(known);
  }
  if (!candidates.length) {
    const mediumPosition = await withTimeout(
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }), Math.min(budget, 8000));
    const medium = candidate(mediumPosition, 30000, currentEarliest);
    if (lastLocationIssue === 'mocked') return null;
    if (medium) candidates.push(medium);
  }
  if (!candidates.length) { clearLocationCache(); return null; }

  const best = candidates.sort((a, b) => (a.fix.accuracy ?? 999) - (b.fix.accuracy ?? 999))[0];
  if ((best.fix.accuracy ?? 999) <= CACHE_ACCURACY_M) cacheFix(best.fix, best.at);
  else clearLocationCache();
  return best.fix;
}

export { clearLocationCache };
