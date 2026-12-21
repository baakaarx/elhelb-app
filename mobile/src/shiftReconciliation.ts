/** Only two successful empty server responses can confirm a locally active shift was closed. */
export async function confirmShiftState<T>(
  initial: T | null,
  locallyActive: boolean,
  retry: () => Promise<{ shift: T | null }>,
  wait: () => Promise<void>,
): Promise<{ shift: T | null; closed: boolean }> {
  if (initial || !locallyActive) return { shift: initial, closed: false };
  await wait();
  // Let failures propagate: a missing response is not a confirmation of closure.
  const result = await retry();
  return { shift: result.shift, closed: result.shift === null };
}

/** A local shift ID alone does not prove which authenticated account owns it. */
export function requireOwnedShift<T extends { id: string; user_id: string }>(shift: T | null | undefined, ownerId: string | null | undefined): T {
  if (!shift || !ownerId || shift.user_id !== ownerId) throw new Error('لم نتأكد من وجود يوم عمل مفتوح تخص هذا الحساب. حدّث الحالة أو ابدأ يوم عمل جديد.');
  return shift;
}
