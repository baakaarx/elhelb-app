import type { BootInfo } from '../modules/offline-boot-identity';

interface OfflineDeadline {
  token: string;
  bootId: string | null;
  expiresAtMonotonicMs: number | null;
}

export function offlineSessionRemainingMs(
  session: OfflineDeadline | null,
  token: string | null,
  bootInfo: BootInfo | null,
): number | null {
  if (!session || !token || session.token !== token || !bootInfo || session.bootId !== bootInfo.id
    || !Number.isSafeInteger(session.expiresAtMonotonicMs) || !Number.isFinite(bootInfo.elapsedMs)) return null;
  return Math.max(0, session.expiresAtMonotonicMs! - bootInfo.elapsedMs);
}

export function canUseOfflineSession(
  session: OfflineDeadline | null,
  token: string | null,
  bootInfo: BootInfo | null,
): boolean {
  const remainingMs = offlineSessionRemainingMs(session, token, bootInfo);
  return remainingMs !== null && remainingMs > 0;
}

/** True only when this boot's monotonic clock proves expiry; a changed or unknown boot needs a server check. */
export function isOfflineSessionExpired(session: OfflineDeadline | null, bootInfo: BootInfo | null): boolean {
  if (!session || !bootInfo || !session.bootId || session.bootId !== bootInfo.id
    || !Number.isSafeInteger(session.expiresAtMonotonicMs) || !Number.isFinite(bootInfo.elapsedMs)) return false;
  return bootInfo.elapsedMs >= session.expiresAtMonotonicMs!;
}
