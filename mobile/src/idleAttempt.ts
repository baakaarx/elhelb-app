/**
 * One «تبرير وقوف» is one stop, and the stop is what the engineer typed — not where the phone
 * happened to be when he pressed send twice.
 *
 * The first version compared the freshly captured fix with the one it had already sent. A retry
 * re-reads the position: the GPS moves a few metres and the accuracy changes, so the comparison
 * failed, a new ID was minted, and the office received a second justification for one stop. That
 * is the exact double count the request identity was added to prevent.
 *
 * Two consequences are pinned here:
 *   - the typed reason identifies the attempt. Editing it is a different justification, so it gets
 *     a new ID and the server keeps both on purpose;
 *   - a retry resends the saved record verbatim and never asks the GPS again, so the location the
 *     manager sees stays the one captured at the moment the engineer actually stopped.
 */
export type IdleAttempt = {
  id: string;
  reason: string;
  location: { lat: number; lng: number; accuracy: number | null };
};

/**
 * @returns the record to send — the saved one when the reason is unchanged, otherwise a new one
 * built from `capture()`. `null` means the position is unavailable and nothing can be sent.
 */
export async function resolveIdleAttempt(
  pending: IdleAttempt | null,
  reason: string,
  capture: () => Promise<IdleAttempt['location'] | null>,
  createId: () => string,
): Promise<IdleAttempt | null> {
  if (pending && pending.reason === reason) return pending;
  const location = await capture();
  if (!location) return null;
  return { id: createId(), reason, location };
}
