import type { Outbox } from './queue';
import { outboxOwnership } from './outboxOwnership';

/**
 * How much work this phone is still holding, as the office reads it.
 *
 * It lives in its own module rather than inside `reports.ts` so it can be tested without a React
 * Native runtime: the arithmetic and, more importantly, the `null` below are the whole product, and
 * `reports.ts` pulls in the native queue on import.
 *
 * The caller puts these on the poll every fifteen seconds, and the office reads a missing count as
 * «this phone has told us nothing». Returning `{pending: 0, rejected: 0}` when the queue cannot be
 * read would therefore be a lie in the reassuring direction: the office would print «all clear» over
 * a phone holding an order, a refused visit and a report it never managed to send. That is the exact
 * confusion this counter exists to end, so a failure returns `null` and travels as unknown.
 *
 * A different account's rows are a genuine zero: they are not this engineer's to report, and saying
 * so is accurate rather than a fallback.
 */
export type OutboxCounts = { pending: number; rejected: number };

export async function outboxCounts(
  open: () => Promise<Outbox>,
  owner: () => Promise<string | null>,
  userId: string | null,
): Promise<OutboxCounts | null> {
  try {
    const queue = await open();
    const snapshot = await queue.snapshot(await owner(), 0, true);
    // Another account's rows are not this engineer's to report.
    if (!outboxOwnership(snapshot.owner, userId, snapshot.count).allowed) return { pending: 0, rejected: 0 };
    let pending = 0, rejected = 0;
    for (const item of snapshot.items) {
      // GPS points go in their own batch and are not what «this phone is holding something» means;
      // counting them would show every engineer mid-shift as permanently behind.
      if (item.kind === 'location') continue;
      if (item.rejected) rejected += 1; else pending += 1;
    }
    return { pending, rejected };
  } catch {
    // Never let a storage problem break the poll the app depends on — and never report it as zero.
    return null;
  }
}
