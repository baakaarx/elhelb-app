export function canUseOfflineSession(
  session: { token: string; expiresAt: number } | null,
  token: string | null,
  now: number,
): boolean {
  return !!session && !!token && session.token === token
    && Number.isSafeInteger(session.expiresAt) && now < session.expiresAt;
}
