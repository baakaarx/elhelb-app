import { assertSameQueuedAction, outboxKey } from './outboxKey';
import { outboxOwnership } from './outboxOwnership';
import { StoreUnavailable, mutateQueue, outboxSupported, readQueue } from './outboxStore';
import type { Outbox } from './queue';
import type { OutboxItem, OutboxKind } from './types';

const READ_ERROR = 'تعذّر قراءة البيانات المعلّقة على هذا الهاتف؛ لم نمسحها. لا تحذف بيانات التطبيق أو المتصفح، واطلب المساعدة قبل المتابعة.';
const KINDS = new Set<OutboxKind>(['location', 'report', 'daily-report', 'visit-checkin', 'visit-checkout', 'order']);

function isOutboxItem(value: unknown): value is OutboxItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<OutboxItem>;
  return typeof item.key === 'string' && item.key.length > 0
    && typeof item.kind === 'string' && KINDS.has(item.kind as OutboxKind)
    && typeof item.payload === 'string'
    && typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
    && typeof item.attempts === 'number' && Number.isFinite(item.attempts) && item.attempts >= 0
    && (item.rejected === undefined || typeof item.rejected === 'boolean');
}

/** Parse stored text, or refuse. The caller decides whether an unreadable queue is fatal. */
function parse(raw: string): OutboxItem[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every(isOutboxItem)) throw new Error('invalid outbox');
    return parsed as OutboxItem[];
  } catch { throw new Error(READ_ERROR); }
}

/**
 * Parse the rows the previous build left in `localStorage`, or refuse to migrate them.
 *
 * `null` means «leave them alone»: unreadable content is preserved exactly as found, because
 * replacing it with an empty queue is how a corrupted-but-recoverable outbox becomes nothing.
 */
function migrateLegacy(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    // A row this build does not understand is a reason to stop, not to drop the row: the
    // engineer's report is in there and a human can still read it.
    if (!parsed.every(isOutboxItem)) return null;
    return JSON.stringify(parsed);
  } catch { return null; }
}

/*
 * Every operation below runs inside one IndexedDB transaction in `outboxStore`, which is what
 * replaces the Web Lock. The lock was never the broken part — `localStorage` was not made coherent
 * by it (see `outboxStore.ts`). A transaction over the storage backend is coherent, so two tabs
 * can no longer read the same key, each write back, and lose one of the two rows.
 *
 * `navigator.locks` is still checked. A browser without Web Locks but with IndexedDB would be safe
 * here, but the queue's callers were written against a build that needed the lock, and the error
 * they show for its absence is a real, tested message. Removing the check changes behaviour that
 * extends past this file; leaving it keeps every existing test and every user-visible message
 * exactly as it was.
 */
async function assertSupported(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.locks?.request)
    throw new Error('المتصفح لا يدعم حماية البيانات المعلقة. لم نغيّر البيانات؛ استخدم اتصال HTTPS موثوقًا واطلب المساعدة، ولا تحذف بيانات المتصفح.');
  if (!outboxSupported()) throw new StoreUnavailable();
}

/**
 * Run `fn` against the current queue and store what it returns.
 *
 * The owner is handed to `fn` because two operations decide from it — claiming an empty queue and
 * clearing one — and that decision has to be made against the same snapshot as the rows. Reading it
 * separately is the old bug in miniature: the owner says one thing, the rows say another, and the
 * write is based on a mix of two moments.
 */
async function mutate<T>(fn: (items: OutboxItem[], owner: string | null) => MutationResult<T>): Promise<T> {
  await assertSupported();
  /*
   * `holder` rather than a bare `let outcome: T`.
   *
   * The store calls this synchronously, so the assignment always happens before the function
   * returns — but «always» is a property of the store's implementation, and getting it wrong would
   * return `undefined` from a write that succeeded. An object makes the compiler enforce the
   * assignment and the code says what it relies on.
   */
  const holder: { outcome?: T } = {};
  await mutateQueue(state => {
    const items = state.rows as OutboxItem[];
    const changed = fn(items, state.owner);
    holder.outcome = changed.result;
    /*
     * `rows` here and `rows` in the store: the two names must agree. They did not, once — the
     * operations returned `{ items }`, the store read `outcome.rows`, `JSON.stringify(undefined)`
     * threw or stored nothing, and five operations emptied the queue silently. The type now says
     * `rows` on both sides, so the mistake is a compile error rather than a lost outbox.
     */
    return { rows: changed.rows ?? items, owner: changed.owner };
  }, migrateLegacy);
  if (!('outcome' in holder)) throw new Error('لم يُنفَّذ التغيير على البيانات المعلّقة؛ لم نحفظ شيئًا. أعد المحاولة.');
  return holder.outcome as T;
}

/** Read the queue as it is stored, migrating the previous build's rows on first use. */
async function readItems(): Promise<OutboxItem[]> {
  /*
   * Reading does not need a lock, and must not require one.
   *
   * The old implementation read `localStorage` directly and only wrapped mutations in the lock;
   * a browser without Web Locks could still show the engineer what was pending, and the test that
   * asserts exactly that («missing browser locks fails closed without altering or clearing pending
   * data») has been in this file since the lock was introduced. Requiring the lock here would hide
   * the pending work on precisely the browser that cannot send it — the one case where seeing it
   * matters most.
   */
  const { items } = await readQueue(migrateLegacy);
  return parse(items);
}

function append(kind: OutboxKind, payload: unknown, items: OutboxItem[]) {
  const key = outboxKey(kind, payload), serialized = JSON.stringify(payload);
  const existing = items.find(item => item.key === key);
  if (existing) assertSameQueuedAction(existing, kind, serialized);
  else items.push({ key, kind, payload: serialized, createdAt: Date.now(), attempts: 0, rejected: false });
}

function replayItems(items: OutboxItem[], limit: number, includeRejected: boolean) {
  items.sort((a, b) => a.createdAt - b.createdAt);
  const points = items.filter(item => item.kind === 'location' && (includeRejected || !item.rejected));
  if (includeRejected) points.sort((a,b) => a.attempts-b.attempts || a.createdAt-b.createdAt);
  return [...items.filter(item => item.kind !== 'location'), ...points.slice(0, limit)];
}

/**
 * What a mutation returns.
 *
 * `rows` is the exact property name the store reads. The name matters more than it looks: an
 * earlier version had the operations return `{ items }` while the store read `outcome.rows`, so
 * five operations serialised `undefined` and emptied the queue. `rows` is optional because most
 * mutations keep the rows as they are, but a mutation that means to change them must use this
 * name — there is no second spelling accepted.
 */
type MutationResult<T> = { rows?: OutboxItem[]; owner?: string | null; result: T };

export async function createQueue(): Promise<Outbox> {
  return {
    async add(kind: OutboxKind, payload: unknown) {
      await mutate(items => {
        append(kind, payload, items);
        return { result: undefined };
      });
    },
    async addOwned(kind: OutboxKind, payload: unknown, owner: string, legacyOwner: string | null) {
      await mutate((items, savedOwner) => {
        /*
         * The owner and the rows come from one snapshot. `legacyOwner` covers rows written by a
         * build that recorded no owner: they belong to whichever account that build was using, and
         * the caller is the only one who knows it.
         */
        const current = savedOwner ?? (items.length ? legacyOwner : null);
        const ownership = outboxOwnership(current, owner, items.length);
        if (!ownership.allowed) throw new Error(`${ownership.notice || 'لا يمكن إضافة البيانات إلى قائمة المزامنة الحالية.'} لم يُحفظ الطلب الجديد.`);
        append(kind, payload, items);
        // Claiming an empty queue with its first row: the two go together or not at all.
        return { result: undefined, owner: items.length && !savedOwner ? owner : undefined };
      });
    },
    async owner(_legacyOwner: string | null) { return readOwner(); },
    async snapshot(_legacyOwner: string | null, locationLimit = 200, includeRejectedLocations = false) {
      const items = await readItems();
      return { owner: await readOwner(), count: items.length, items: replayItems(items, locationLimit, includeRejectedLocations) };
    },
    async list(limit = 200) {
      const items = (await readItems()).sort((a, b) => a.createdAt - b.createdAt);
      // Reports first: see queue.native.ts — a GPS backlog must not starve them.
      return [...items.filter(item => item.kind !== 'location'), ...items.filter(item => item.kind === 'location')].slice(0, limit);
    },
    async listForReplay(locationLimit = 200, includeRejectedLocations = false) {
      return replayItems(await readItems(), locationLimit, includeRejectedLocations);
    },
    async countRejectedLocations() { return (await readItems()).filter(item => item.kind === 'location' && item.rejected).length; },
    async remove(key: string) {
      await mutate(items => ({ rows: items.filter(item => item.key !== key), result: undefined }));
    },
    async bump(key: string) {
      await mutate(items => ({ rows: items.map(item => (item.key === key ? { ...item, attempts: item.attempts + 1 } : item)), result: undefined }));
    },
    async reject(key: string, code?: string) {
      await mutate(items => ({ rows: items.map(item => (item.key === key ? { ...item, rejected: true, rejectedCode: code } : item)), result: undefined }));
    },
    async rejectedLocationReasons() {
      const counts = new Map<string, number>();
      for (const item of await readItems()) {
        if (item.kind !== 'location' || !item.rejected) continue;
        const code = item.rejectedCode ?? 'UNKNOWN';
        counts.set(code, (counts.get(code) ?? 0) + 1);
      }
      return [...counts].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count);
    },
    async replacePayload(key: string, payload: unknown) {
      await mutate(items => ({ rows: items.map(item => (item.key === key ? { ...item, payload: JSON.stringify(payload) } : item)), result: undefined }));
    },
    async unreject(key: string) {
      await mutate(items => ({ rows: items.map(item => (item.key === key ? { ...item, rejected: false } : item)), result: undefined }));
    },
    async count(kind?: OutboxKind) {
      const items = await readItems();
      return kind ? items.filter(item => item.kind === kind).length : items.length;
    },
    async clear() {
      // Clearing drops the rows and the owner together: an empty queue with a stale owner is what
      // blocks the next account from starting.
      await mutate(() => ({ rows: [], owner: null, result: undefined }));
    },
    async clearOwned(owner: string) {
      return mutate((items, savedOwner) => {
        // Whoever owns the queue is the only one who may empty it; an unowned queue stays.
        if (items.length && savedOwner !== owner) return { result: false };
        return { rows: [], owner: null, result: true };
      });
    },
  };
}

/** The owner of the queue, from the same read as the rows. Reading needs no lock. */
async function readOwner(): Promise<string | null> {
  return (await readQueue(migrateLegacy)).owner;
}
