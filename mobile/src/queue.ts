import type { OutboxItem, OutboxKind } from './types';

export interface Outbox {
  add(kind: OutboxKind, payload: unknown): Promise<void>;
  /** Atomically check/claim ownership and append; legacyOwner is only used for pre-upgrade data. */
  addOwned(kind: OutboxKind, payload: unknown, owner: string, legacyOwner: string | null): Promise<void>;
  owner(legacyOwner: string | null): Promise<string | null>;
  snapshot(legacyOwner: string | null, locationLimit?: number, includeRejectedLocations?: boolean): Promise<{owner: string | null; count: number; items: OutboxItem[]}>;
  list(limit?: number): Promise<OutboxItem[]>;
  /** All field actions in FIFO order, plus a bounded batch of GPS points. */
  listForReplay(locationLimit?: number, includeRejectedLocations?: boolean): Promise<OutboxItem[]>;
  countRejectedLocations(): Promise<number>;
  /**
   * Why the points were refused, grouped by cause.
   *
   * A count alone told the engineer that something was wrong and nothing about what to do. The
   * causes need different answers — a shifted clock is fixed in the phone's settings, a point
   * outside the shift means the office closed it early — so the reason has to survive on the row.
   */
  rejectedLocationReasons(): Promise<Array<{ code: string; count: number }>>;
  remove(key: string): Promise<void>;
  bump(key: string): Promise<void>;
  reject(key: string, code?: string): Promise<void>;
  /**
   * Rewrite a queued payload in place, keeping its id, order and attempts.
   *
   * Used when an order was queued behind a visit that the server has permanently refused: the order
   * is a sale document and must still reach the office, but it can no longer reference a visit that
   * will never exist. Detaching it is the only way to send it without inventing a visit.
   */
  replacePayload(key: string, payload: unknown): Promise<void>;
  unreject(key: string): Promise<void>;
  count(kind?: OutboxKind): Promise<number>;
  /** Drops everything queued on the device (used when an account is erased). */
  clear(): Promise<void>;
  clearOwned(owner: string, legacyOwner: string | null): Promise<boolean>;
}
/**
 * Metro resolves `./queue` to `queue.native.ts` (expo-sqlite) on iOS/Android and to
 * `queue.web.ts` (localStorage) on web. This module only exists so TypeScript and
 * non-Metro tooling see the shared contract; it is never bundled by Metro.
 */
export function createQueue(): Promise<Outbox> {
  throw new Error('The platform outbox is selected by Metro (queue.native.ts / queue.web.ts).');
}
