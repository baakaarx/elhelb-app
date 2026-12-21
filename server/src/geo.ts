
export interface GeoPoint {
  lat: number; lng: number; accuracy: number | null; speed: number | null; recordedAt: number;
}
export function haversine(a: Pick<GeoPoint, 'lat' | 'lng'>, b: Pick<GeoPoint, 'lat' | 'lng'>): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 6371008.8 * 2 * Math.atan2(Math.sqrt(Math.min(1, Math.max(0, h))), Math.sqrt(Math.max(0, 1 - h)));
}
/**
 * Conservative travelled distance, not a validated payroll or reimbursement figure.
 *
 * The naive sum of consecutive fixes failed in the field: a parked phone with ±20m GPS jitter
 * "drove" several kilometers, and one bad fix dragged the total with it. Here the *step*
 * between fixes is median-filtered over a small window, so symmetric GPS noise cancels out
 * while real movement (which repeats the same direction) survives.
 *
 * Two tiers then decide what is added: a step bigger than the accuracy behind it is travel on
 * its face (that is the sparse, vehicle-scale case), while the small steps a walking engineer
 * produces every few seconds only count once they have walked in one direction for several
 * steps in a row — a parked receiver's median steps change direction too often to reach that
 * run, so jitter still adds nothing.
 */
const STEP_WINDOW = 5;
const MIN_STEP_METERS = 10;
/** The smallest median step still worth counting as travel once it walks in one direction. */
const SMALL_STEP_METERS = 0.5;
/** Consecutive same-direction small steps before they count — a run this long is a walk, not noise. */
const COHERENT_STEPS = 16;
const MAX_HUMAN_SPEED_MPS = 55; // ~200 km/h, above any field visit
const MAX_USABLE_ACCURACY_M = 100;

/**
 * Median of the first `count` slots, sorted in place on a scratch buffer.
 *
 * The window never holds more than five values, and this runs three times per GPS fix — for a
 * month's register that is millions of calls, so it allocates nothing and does not use the
 * generic sort the first version called (which dominated the cost of every KPI export).
 */
function medianOf(slots: number[], count: number, scratch: number[]): number {
  for (let index = 0; index < count; index++) scratch[index] = slots[index];
  for (let index = 1; index < count; index++) {
    const value = scratch[index];
    let cursor = index - 1;
    while (cursor >= 0 && scratch[cursor] > value) { scratch[cursor + 1] = scratch[cursor]; cursor--; }
    scratch[cursor + 1] = value;
  }
  const middle = count >> 1;
  return count % 2 ? scratch[middle] : (scratch[middle - 1] + scratch[middle]) / 2;
}

export function distanceMeters(points: GeoPoint[]): number {
  const usable = points.filter(p => p.accuracy === null || (p.accuracy > 0 && p.accuracy <= MAX_USABLE_ACCURACY_M));
  if (usable.length < 2) return 0;
  // Fixed windows instead of an array of objects: the same numbers, built without allocating.
  const latSteps = new Array<number>(STEP_WINDOW).fill(0);
  const lngSteps = new Array<number>(STEP_WINDOW).fill(0);
  const secondsSteps = new Array<number>(STEP_WINDOW).fill(0);
  const scratch = new Array<number>(STEP_WINDOW).fill(0);
  const stepScratch = new Array<number>(STEP_WINDOW).fill(0);
  let count = 0;
  let total = 0;
  let hasDirection = false;
  let smoothDirLat = 0;
  let smoothDirLng = 0;
  let coherentRun = 0;
  for (let index = 1; index < usable.length; index++) {
    const previous = usable[index - 1];
    const current = usable[index];
    const seconds = (current.recordedAt - previous.recordedAt) / 1000;
    if (seconds <= 0 || seconds > 600) { count = 0; hasDirection = false; coherentRun = 0; continue; }
    if (count === STEP_WINDOW) {
      // Drop the oldest of the five so the newest fits.
      for (let slot = 0; slot < STEP_WINDOW - 1; slot++) {
        latSteps[slot] = latSteps[slot + 1];
        lngSteps[slot] = lngSteps[slot + 1];
        secondsSteps[slot] = secondsSteps[slot + 1];
      }
      count = STEP_WINDOW - 1;
    }
    latSteps[count] = current.lat - previous.lat;
    lngSteps[count] = current.lng - previous.lng;
    secondsSteps[count] = seconds;
    count++;
    const dLat = medianOf(latSteps, count, scratch);
    const dLng = medianOf(lngSteps, count, scratch);
    const stepSeconds = medianOf(secondsSteps, count, stepScratch);
    if (stepSeconds <= 0) continue;
    const meters = haversine(current, { lat: current.lat + dLat, lng: current.lng + dLng });
    if (meters / stepSeconds > MAX_HUMAN_SPEED_MPS) continue; // a bad fix, not a trip
    const accuracy = ((previous.accuracy ?? 0) + (current.accuracy ?? 0)) / 2;
    // The heading a step is judged against is an exponential average of recent steps: a walker's
    // average points down the road even when a single reading scatters, while a parked receiver's
    // average wanders with the jitter and never holds a step in front of it for long.
    const prevSmoothLat = smoothDirLat;
    const prevSmoothLng = smoothDirLng;
    smoothDirLat = smoothDirLat * 0.9 + dLat;
    smoothDirLng = smoothDirLng * 0.9 + dLng;
    if (meters >= Math.max(MIN_STEP_METERS, accuracy)) {
      // Move larger than the uncertainty behind it: travel on its face.
      total += meters;
      hasDirection = true; coherentRun = 0;
      continue;
    }
    if (meters < SMALL_STEP_METERS) continue; // rounding, not movement
    if (hasDirection && prevSmoothLat * dLat + prevSmoothLng * dLng > 0) {
      coherentRun += 1;
      if (coherentRun >= COHERENT_STEPS) total += meters;
    } else {
      coherentRun = 1; // heading slipped: restart the run that proves this is a walk
    }
    hasDirection = true;
  }
  return total;
}
const dayBoundsCache = new Map<string, { start: number; end: number }>();
export function dayBounds(date: string, timezone: string): { start: number; end: number } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid date');
  const noon = new Date(`${date}T12:00:00Z`);
  if (!Number.isFinite(noon.getTime()) || noon.toISOString().slice(0, 10) !== date) throw new Error('Invalid date');
  const key = `${timezone}|${date}`;
  const cached = dayBoundsCache.get(key);
  if (cached) return { ...cached };
  // Search the first instant whose local calendar date reaches the boundary. Unlike sampling
  // whole-hour offsets, this handles half-hour transitions, midnight jumps and skipped days.
  const boundary = (day: string) => {
    const utc = Date.parse(`${day}T00:00:00Z`);
    let lo = utc - 3 * 86400000, hi = utc + 3 * 86400000;
    while (hi - lo > 1) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (localDate(timezone, mid) < day) lo = mid; else hi = mid;
    }
    return hi;
  };
  const start = boundary(date);
  if (localDate(timezone, start) !== date) throw new Error('This calendar day does not exist in the configured timezone');
  const next = new Date(noon.getTime() + 86400000).toISOString().slice(0, 10);
  const end = boundary(next);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('Invalid day');
  if (dayBoundsCache.size >= 1024) dayBoundsCache.delete(dayBoundsCache.keys().next().value!);
  dayBoundsCache.set(key, { start, end });
  return { start, end };
}
const dateFormatters = new Map<string, Intl.DateTimeFormat>();
export function localDate(timezone: string, time = Date.now()): string {
  let formatter = dateFormatters.get(timezone);
  if (!formatter) { formatter = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }); dateFormatters.set(timezone, formatter); }
  const parts = formatter.formatToParts(time);
  const value = (type: string) => parts.find(p => p.type === type)?.value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}

/**
 * Is this fix physically possible after the previous one?
 *
 * Mock-location detection on the phone rests on a flag the OS may simply not provide, so a phone
 * with a spoofer installed can report anything, including a position that jumps across the country
 * and back. Nothing on the server looked at whether a fix was possible: a point 400 km from the last
 * one, two minutes later, was stored and counted in the day's distance like any other.
 *
 * This is deliberately conservative. It does not reject a fast vehicle, a bad tunnel fix that comes
 * back where it started, or a phone whose clock lags. It rejects only what no vehicle can do, and it
 * compares against the *reported* accuracy as well, because a fix that admits to ±200 m cannot be
 * used to prove a 40 m move.
 *
 * Returns `null` when the move is possible (or when there is nothing to compare against), and a
 * reason when it is not.
 */
export const IMPOSSIBLE_SPEED_MPS = 90; // 324 km/h — above any car, below «clearly fabricated»
/**
 * Below this gap, a speed is not measurable: metres of GPS noise over a tenth of a second is not a
 * vehicle, it is rounding. The phone sends fixes every second, and the first one after a shift start
 * lands a fraction of a second after the start's own fix.
 */
export const MIN_INTERVAL_SECONDS = 5;
export function implausibleMove(
  previous: Pick<GeoPoint, 'lat' | 'lng' | 'recordedAt'> & { accuracy?: number | null },
  next: Pick<GeoPoint, 'lat' | 'lng' | 'recordedAt'> & { accuracy?: number | null },
): { code: 'IMPOSSIBLE_SPEED' | 'IDENTICAL_COORDINATES'; distanceMeters: number; seconds: number } | null {
  const seconds = (next.recordedAt - previous.recordedAt) / 1000;
  const distance = haversine(previous, next);
  // A clock that went backwards is the clock-skew rule's problem, not this one, and it must be
  // settled before the distance checks: otherwise a fix is classified as «identical» or «jumping»
  // depending on a timestamp that cannot be trusted.
  if (seconds <= 0) return null;
  /*
   * A tiny gap is not evidence of anything.
   *
   * The first fix after the shift starts is recorded a fraction of a second after the start's own
   * fix, and it is a few metres away — a genuine reading that this check refused, because dividing
   * a metre by 0.2 s produces a speed no vehicle reaches. Two fixes closer together than this are
   * treated as the same moment: GPS accuracy is metres and the clock is milliseconds, so a speed
   * computed across a shorter gap is noise, not evidence.
   */
  if (seconds < MIN_INTERVAL_SECONDS) return null;
  /*
   * A stream of fixes at exactly the same coordinates, with the same accuracy, is what a mocked
   * provider returns when it is pinned. Real GPS wanders by a few metres even when the phone is on a
   * desk — the noise is the signal here, and its absence is the evidence.
   *
   * Only a long run counts: a brief stop under a bridge can produce identical readings, and a test
   * that rejects a single repeat would refuse honest fixes at every red light.
   */
  if (distance < IDENTICAL_FIX_METERS) {
    // The caller decides whether this is a long run; see `identicalRun` below.
    return { code: 'IDENTICAL_COORDINATES', distanceMeters: distance, seconds };
  }
  // A fix that admits to poor accuracy cannot be used to prove a jump.
  const slack = Math.max(0, (Number(previous.accuracy) || 0) + (Number(next.accuracy) || 0));
  if (distance - slack <= IMPOSSIBLE_SPEED_MPS * seconds) return null;
  return { code: 'IMPOSSIBLE_SPEED', distanceMeters: distance, seconds };
}

/** How close two fixes must be to count as «the same spot» despite GPS noise. */
export const IDENTICAL_FIX_METERS = 5;

/**
 * True when at least `runLength` consecutive fixes report the same spot and the same accuracy.
 *
 * A pinned mock provider produces a flat line; a parked car under open sky does not, because a real
 * receiver keeps re-solving and the answer wobbles. The accuracy is part of the test for the same
 * reason: a real receiver's estimate moves too.
 */
export function identicalRun(
  points: Array<Pick<GeoPoint, 'lat' | 'lng'> & { accuracy?: number | null }>,
  runLength = 20,
): boolean {
  if (points.length < runLength) return false;
  const first = points[0];
  let run = 1;
  for (let index = 1; index < points.length; index++) {
    const point = points[index];
    if (haversine(first, point) < IDENTICAL_FIX_METERS && Number(point.accuracy) === Number(first.accuracy)) {
      run += 1;
      if (run >= runLength) return true;
    } else return false;
  }
  return false;
}
