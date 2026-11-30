import type { CheckOutBody } from './api';

export type CheckoutDelivery = { status: 'sent' } | { status: 'queued'; reason: 'dependency' | 'connection' | 'session' | 'storage' | 'confirmation' | 'rejected'; detail?: string };

/** Save the original identity and time first. Even a 4xx could come from an intermediary. */
export async function deliverCheckoutSafely(visitId: string, body: CheckOutBody & { requestId: string; requestCapturedAt: number }, ops: {
  save(id: string, value: CheckOutBody & { recordedAt: number }): Promise<void>;
  send(id: string, value: CheckOutBody): Promise<unknown>;
  remove(key: string): Promise<void>;
  reject(key: string): Promise<void>;
}, pendingCheckIn: boolean): Promise<CheckoutDelivery> {
  const key = `checkout:${visitId}`;
  await ops.save(visitId, { ...body, recordedAt: body.requestCapturedAt });
  if (pendingCheckIn) return { status: 'queued', reason: 'dependency' };
  try { await ops.send(visitId, body); }
  catch (error) {
    const { status = 0, code } = (error ?? {}) as { status?: number; code?: string };
    if (code === 'ACTION_CONFIRMATION_UNCERTAIN') return { status: 'queued', reason: 'confirmation' };
    if (status === 401) return { status: 'queued', reason: 'session' };
    if (status === 0 || status === 408 || status === 429 || status >= 500) return { status: 'queued', reason: 'connection' };
    // Keep even rejected data: a proxy response does not prove that the original cannot arrive.
    try { await ops.reject(key); } catch { return { status: 'queued', reason: 'storage' }; }
    return { status: 'queued', reason: 'rejected', detail: error instanceof Error ? error.message : undefined };
  }
  try { await ops.remove(key); } catch { return { status: 'queued', reason: 'storage' }; }
  return { status: 'sent' };
}
