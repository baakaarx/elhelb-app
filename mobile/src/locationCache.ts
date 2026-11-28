import type { TrustedFix } from './locationIntegrity';

interface CachedFix { fix: TrustedFix; at: number }

/** Native last-known fixes obey the same freshness window as our in-memory cache. */
export function lastKnownMaxAge(maxAgeMs: number): number | null {
  return Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : null;
}
let cached: CachedFix | null = null;

/** Return the last precise fix while it is still inside the caller's freshness window. */
export function getCachedFix(maxAgeMs: number, now = Date.now()): TrustedFix | null {
  if (!cached || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || !Number.isFinite(now) || now < cached.at || now - cached.at >= maxAgeMs) return null;
  return cached.fix;
}

export function cacheFix(fix: TrustedFix, at = Date.now()): void {
  cached = { fix, at };
}

export function clearLocationCache(): void {
  cached = null;
}

/** A system-reported simulated position makes any earlier cached coordinate unsafe to reuse. */
export function discardCachedFixForMockLocation(): void {
  clearLocationCache();
}

/** OS timestamps, not the time we happened to read a fix, determine its age. */
export function freshPositionTimestamp(timestamp: number, now: number, maxAgeMs: number): boolean {
  return Number.isFinite(timestamp) && timestamp > 0 && Number.isFinite(now)
    && Number.isFinite(maxAgeMs) && maxAgeMs >= 0 && timestamp <= now && now - timestamp <= maxAgeMs;
}
