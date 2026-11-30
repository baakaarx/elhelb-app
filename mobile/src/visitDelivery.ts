import type { VisitInput } from './types';

export type VisitDelivery = { status: 'sent' } | { status: 'queued'; reason: 'connection' | 'session' | 'storage' | 'confirmation' };

/** Save the retry identity before the live request; replay uses the original captured time. */
export async function deliverVisitSafely(visit: VisitInput, ops: {
  save(value: VisitInput & { recordedAt: number }): Promise<void>;
  send(value: VisitInput): Promise<unknown>;
  remove(id: string): Promise<void>;
}, now = Date.now()): Promise<VisitDelivery> {
  await ops.save({ ...visit, recordedAt: now });
  try {
    // Live requests retain server-clock semantics; the saved copy is for a later replay.
    await ops.send(visit);
  } catch (error) {
    const { status = 0, code } = (error ?? {}) as { status?: number; code?: string };
    if (code === 'ACTION_CONFIRMATION_UNCERTAIN' || code === 'VISIT_ID_IN_USE') return { status:'queued', reason:'confirmation' };
    if (status === 401) return { status:'queued', reason:'session' };
    if (status === 0 || status === 408 || status === 429 || status >= 500) return { status:'queued', reason:'connection' };
    // The server refused this initial attempt. Only permit editing after local removal succeeds.
    try { await ops.remove(visit.id); }
    catch { return { status:'queued', reason:'storage' }; }
    throw error;
  }
  try { await ops.remove(visit.id); }
  catch { return { status:'queued', reason:'storage' }; }
  return { status:'sent' };
}
