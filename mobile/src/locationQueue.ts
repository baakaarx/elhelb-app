import type { GeoPoint, OutboxItem } from './types';
import type { Outbox } from './queue';

/** Parse by row key, preserving unreadable rows, and remove only after an acknowledged batch. */
export async function replayLocationOutbox(
  items: OutboxItem[],
  queue: Pick<Outbox, 'remove' | 'reject' | 'bump'>,
  send: (points: GeoPoint[]) => Promise<{ accepted: number; duplicates: number; refused?: Array<{ id: string; code: string }> }>,
): Promise<number> {
  const attemptsById = new Map(items.map(item => [item.key, item.attempts]));
  const locations: GeoPoint[] = [];
  for (const item of items) {
    if (item.kind !== 'location') continue;
    try {
      const point: unknown = JSON.parse(item.payload);
      if (!point || typeof point !== 'object' || (point as GeoPoint).id !== item.key) throw Error('invalid queued point');
      locations.push(point as GeoPoint);
    } catch { await queue.bump(item.key); await queue.reject(item.key, 'LOCAL_UNREADABLE'); }
  }
  return sendLocationChunks(locations, async points => {
    const result = await send(points);
    if (!result || !Number.isInteger(result.accepted) || !Number.isInteger(result.duplicates)
        || result.accepted < 0 || result.duplicates < 0) {
      throw new Error('تعذر التأكد من وصول نقاط الموقع للسيرفر.');
    }
    /*
     * The server refuses a single point instead of the batch, and names it. `accepted + duplicates`
     * used to have to equal the batch, and anything else meant «the reply cannot be trusted, retry».
     * The named refusals are a third category: they are accounted for, and they are returned as
     * `rejected` so `sendLocationChunks` marks exactly those rows — not the whole batch, and not by
     * bisecting, which cost up to 2n-1 round trips over the connection that was already failing.
     */
    const refused = Array.isArray(result.refused) ? result.refused : [];
    if (result.accepted + result.duplicates + refused.length !== points.length) {
      // Thrown without a 4xx status on purpose: the caller treats it as «could not confirm», so the
      // points stay in the outbox untouched — not removed, not marked rejected — and the next replay
      // retries them. An unaccounted reply is not evidence that any single point was bad.
      throw new Error('تعذر التأكد من وصول نقاط الموقع للسيرفر.');
    }
    return refused.map(item => ({ id: item.id, code: item.code }));
  }, id => queue.remove(id), async (id, code) => {
    /*
     * A fix refused for being outside its shift is refused deterministically: the server widens
     * the window by the tolerated clock skew, so what remains lies well outside a window that
     * never moves unless the office rewrites the closing time. Rejected rows are only resent on
     * a manual retry, so a second refusal (attempts >= 1) means that retry already happened —
     * drop the row instead of notifying forever. Every other reason keeps the kept-for-review
     * behaviour: those can be fixed on the phone (clock, mock provider) and then succeed.
     */
    if (code === 'LOCATION_OUTSIDE_SHIFT' && (attemptsById.get(id) ?? 0) >= 1) { await queue.remove(id); return; }
    await queue.bump(id); await queue.reject(id, code);
  });
}

/**
 * Send accepted fixes once and isolate rejected ones. A rejected fix stays on the device, marked
 * for review/manual retry; it must not block newer fixes or be mistaken for a delivered point.
 */
export async function sendLocationChunks(
  // `send` may name the points the server refused — a third outcome besides «accepted» and
  // «could not be delivered». Naming them is what stops one bad fix from costing the whole batch.
  locations: GeoPoint[],
  send: (points: GeoPoint[]) => Promise<Array<{ id: string; code?: string }> | void>,
  remove: (id: string) => Promise<void>,
  reject: (id: string, code?: string) => Promise<void>,
): Promise<number> {
  let sent = 0;
  async function sendChunk(chunk: GeoPoint[]): Promise<boolean> {
    let refused: Array<{ id: string; code?: string }> | void;
    try {
      refused = await send(chunk);
    } catch (error) {
      const status = (error as { status?: number }).status ?? 0;
      // A clock problem can affect the whole batch; preserve it for automatic retry after fixing
      // the phone clock, rather than classifying every fix as individually invalid.
      if ((error as { code?: string }).code === 'CLOCK_SKEW') throw error;
      if (status !== 400 && status !== 422) return false;
      if (chunk.length === 1) { await reject(chunk[0].id, (error as { code?: string }).code); return true; }
      const middle = Math.floor(chunk.length / 2);
      return await sendChunk(chunk.slice(0, middle)) && await sendChunk(chunk.slice(middle));
    }
    /*
     * Bookkeeping runs outside the try above, on purpose. A failure to delete or reject a row is a
     * local storage problem, not a server verdict: if it were caught there it would be read as a
     * 4xx batch rejection and would trigger a bisect (up to 2n-1 round trips) over points the server
     * had already stored. It propagates instead, so the caller retries the queue idempotently.
     */
    const refusedCodes = new Map<string, string | undefined>();
    for (const entry of Array.isArray(refused) ? refused : []) refusedCodes.set(entry.id, entry.code);
    for (const point of chunk) {
      if (refusedCodes.has(point.id)) { await reject(point.id, refusedCodes.get(point.id)); continue; }
      await remove(point.id);
    }
    sent += chunk.length - refusedCodes.size;
    return true;
  }
  for (let i = 0; i < locations.length; i += 80) {
    if (!await sendChunk(locations.slice(i, i + 80))) break;
  }
  return sent;
}
