import type { OutboxItem } from './types';

/** Best-effort, in-memory pacing for transient action failures, scoped to the owner and row. */
export function createReplayBackoff(now: () => number = Date.now, limit = 1000) {
  const state = new Map<string, { failures: number; at: number; until: number }>();
  const key = (owner: string, item: OutboxItem) => JSON.stringify([owner, item.kind, item.key]);
  const clear = (owner: string, item: OutboxItem) => { state.delete(key(owner, item)); };
  return {
    canAttempt(owner: string, item: OutboxItem): boolean {
      const k = key(owner, item), entry = state.get(k), time = now();
      if (!entry) return true;
      // A backwards clock change must not keep an action paused indefinitely.
      if (time < entry.at) { state.delete(k); return true; }
      return time >= entry.until;
    },
    failure(owner: string, item: OutboxItem): void {
      const k = key(owner, item), time = now(), previous = state.get(k);
      const failures = Math.min((previous && time >= previous.at ? previous.failures : 0) + 1, 6);
      const delay = Math.min(15_000 * 2 ** (failures - 1), 300_000);
      state.delete(k);
      state.set(k, { failures, at: time, until: time + delay });
      while (state.size > limit) state.delete(state.keys().next().value!);
    },
    clear,
  };
}
export type ReplayBackoff = ReturnType<typeof createReplayBackoff>;
