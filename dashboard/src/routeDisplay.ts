import type { RouteResponse } from './types';

type Fix = RouteResponse['points'][number];
export type DisplayFix = Fix & { breakBefore: boolean };
const MAX_GAP_MS = 10 * 60 * 1000;
/** A fix landing further than this (metres per second from its neighbour) never connects. */
const MAX_JUMP_MPS = 90; // matches the server's IMPOSSIBLE_SPEED_MPS
/** The farthest an uncertainty skip may reach; the raw accuracy sum ran into hundreds of metres. */
const MAX_SKIP_METERS = 35;
/** The longest honest bridge over skipped weak readings before the path must break instead. */
const MAX_BRIDGE_METERS = 250;

function meters(a: Fix, b: Fix): number {
  const rad = Math.PI / 180, dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 6371008.8 * 2 * Math.atan2(Math.sqrt(Math.min(1, Math.max(0, h))), Math.sqrt(Math.max(0, 1 - h)));
}

/** Display only: never alter stored fixes or computed distances. A move within the combined
 * reported uncertainty is ambiguous, not proof of travel; a fix that teleports breaks the line,
 * and weak readings only bridge as far as MAX_BRIDGE_METERS — never a long straight cut. */
export function displayRoute(points: Fix[], raw = false): DisplayFix[] {
  const result: DisplayFix[] = [];
  let previous: Fix | undefined, anchor: Fix | undefined, broken = true;
  for (const point of points) {
    if (previous && (point.shiftId !== previous.shiftId || point.recordedAt - previous.recordedAt > MAX_GAP_MS || point.recordedAt < previous.recordedAt)) {
      broken = true; anchor = undefined;
    }
    if (previous && point.recordedAt > previous.recordedAt) {
      const jumpMeters = meters(previous, point);
      const jumpSeconds = (point.recordedAt - previous.recordedAt) / 1000;
      if (jumpMeters / jumpSeconds > MAX_JUMP_MPS) { broken = true; anchor = undefined; }
    }
    previous = point;
    if (!raw && point.accuracy != null && (point.accuracy <= 0 || point.accuracy > 100)) {
      // Weak reading: keep the anchor so the walk either side of it may bridge below — but only
      // within MAX_BRIDGE_METERS, checked there, so no long straight line through the blind.
      continue;
    }
    if (!raw && anchor && point.accuracy != null && anchor.accuracy != null &&
      meters(anchor, point) <= Math.min(Math.max(10, anchor.accuracy + point.accuracy), MAX_SKIP_METERS)) continue;
    if (!raw && anchor && !broken && meters(anchor, point) > MAX_BRIDGE_METERS) broken = true;
    result.push({ ...point, breakBefore: broken });
    anchor = point; broken = false;
  }
  return result;
}

export function routeSegments(points: DisplayFix[]): DisplayFix[][] {
  const segments: DisplayFix[][] = [];
  for (const point of points) {
    if (point.breakBefore || !segments.length) segments.push([]);
    segments[segments.length - 1].push(point);
  }
  return segments;
}
