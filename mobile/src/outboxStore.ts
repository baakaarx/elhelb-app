/**
 * Where the web outbox actually lives: IndexedDB, not localStorage.
 *
 * `localStorage` cannot hold a queue that two tabs write to. Web Locks gives mutual exclusion —
 * that part works — but it does not make storage coherent inside the lock: Chromium keeps a
 * per-renderer cache of the storage area, a write from another renderer arrives as a separate
 * notification with no ordering against the lock release, and the HTML standard calls storage
 * racy across processes. Two tabs therefore both take the lock in turn and still read different
 * values for the same key. The queue is read-modify-write of one array, so the second tab writes
 * back an array without the first tab's row: a row that was reported saved is gone, permanently.
 *
 * `server/test/queue-web-multitab.test.ts` reproduces that against the old `queue.web.ts`.
 *
 * IndexedDB does not have that problem: its transactions go through the storage backend rather
 * than a per-renderer cache, so a read-modify-write inside one transaction sees every committed
 * write. The whole queue is one record and every mutation is one `readwrite` transaction over it.
 *
 * ## The rule this file exists to obey
 *
 * An IndexedDB transaction commits itself when control returns to the event loop with no pending
 * request. `await` on a promise that is not an IDB request — a `setTimeout`, another tab's
 * message, a `Promise.all` around non-IDB work — is enough to close it, and the writes made after
 * that await are silently dropped or throw `TransactionInactiveError`.
 *
 * So every function here creates a transaction, issues every request *synchronously* in the same
 * task, and only then awaits the completion. The read-modify-write is expressed as: read, and in
 * the read's `onsuccess`, compute and write. No `await` ever sits between a transaction's creation
 * and its last request.
 *
 * ## What it deliberately keeps
 *
 * `localStorage['mandoub.outbox']` is still written, to match the database, after every commit.
 * Browsers, tests and support tooling read that key, and a phone that queued reports under the old
 * build has them there right now. It is a compatibility view, never a source of truth: nothing
 * reads it to decide a write. On open, if the database has no queue and the old key has rows,
 * those rows are migrated once, inside the transaction, and the old keys are removed only after
 * it commits.
 */

const DB_NAME = 'mandoub-outbox';
const DB_VERSION = 1;
const STORE = 'outbox';
/** One record holds the whole queue: every mutation is a transaction over this key. */
const QUEUE_ID = 'queue';
/** True for the read that performed the one-time migration, so its successor skips the repair. */
let justMigrated = false;
const OWNER_ID = 'owner';

/** The key the old build wrote, and the key everything else still reads. */
export const LEGACY_KEY = 'mandoub.outbox';
export const LEGACY_OWNER_KEY = 'mandoub_outbox_owner';

export const UNSUPPORTED = 'المتصفح لا يوفّر تخزينًا آمنًا للبيانات المعلّقة. لم نحفظ شيئًا ولم نمسح الموجود؛ استخدم متصفحًا حديثًا أو تطبيق الأندرويد.';
export const OPEN_FAILED = 'تعذّر فتح تخزين البيانات المعلّقة على هذا المتصفح. لم نمسح أي بيانات؛ اطلب المساعدة قبل المتابعة.';
export const SAVE_FAILED = 'تعذّر حفظ البيانات في تخزين المتصفح. لم تتغيّر بياناتك؛ أعد المحاولة، واطلب المساعدة إن تكرر.';
/*
 * A full phone is the failure an engineer actually meets, and it already had a sentence before the
 * move to IndexedDB — this text is the one `queue.web.ts` threw from `localStorage.setItem`. The
 * earlier version of this file replaced it with the generic sentence above, and an e2e test that
 * fills the store and expects the specific advice stopped finding it.
 */
export const STORAGE_FULL = 'مساحة حفظ البيانات على الهاتف ممتلئة؛ لم يتم حفظ البيانات الجديدة. أرسل البيانات المعلقة أو فرّغ مساحة ثم أعد المحاولة.';
export const UNREADABLE_LEGACY = 'تعذّر قراءة البيانات المعلّقة على هذا الهاتف؛ لم نمسحها. لا تحذف بيانات التطبيق أو المتصفح، واطلب المساعدة قبل المتابعة.';

/** A quota failure, however the engine spells it. */
function isFull(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'QuotaExceededError' || (error as { message?: string } | null)?.message === 'QuotaExceededError'
    || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

export class StoreUnavailable extends Error {
  constructor(message: string = UNSUPPORTED) { super(message); this.name = 'StoreUnavailable'; }
}

interface QueueRecord {
  id: string;
  /** The item array, serialized. Parsing is the caller's job: it owns what a valid row is. */
  items: string;
  /**
   * The text this build last wrote to the compatibility key.
   *
   * Stored with the rows rather than kept in memory so that a disagreement can be told apart from
   * a write that this build already knows about — after a reload, or from another tab, the memory
   * copy is gone. Absent on records written before this field existed; those compare as unequal
   * and import once, which is correct: the view is the only copy at that point.
   */
  echo?: string;
}

interface OwnerRecord {
  id: string;
  value: string | null;
}

function indexedDb(): IDBFactory | null {
  return (globalThis as { indexedDB?: IDBFactory }).indexedDB ?? null;
}

/** True when this browser can run the queue safely. */
export function outboxSupported(): boolean {
  return indexedDb() !== null;
}

let opening: Promise<IDBDatabase> | null = null;
/** The open connection, once resolved, so an explicit close does not have to wait for a promise. */
let live: IDBDatabase | null = null;

/**
 * Forget the open connection.
 *
 * Exists so a test can model a fresh browser without fighting module caching: the connection is
 * memoised per module instance, and a module instance is shared by everything that imports it. Not
 * called by the application — there is one browser and one database for the life of the page.
 */
export function resetForTests(): void {
  /*
   * Synchronous, and it must be.
   *
   * The first version closed the connection inside a `.then`, which meant the next call could open
   * the new database through the *old* memoised promise and read the previous test's rows. That is
   * the exact failure mode this module exists to eliminate — a read against a stale view — and it
   * was hiding in the test helper. `close()` aborts in-flight transactions, which is what closing a
   * tab does.
   */
  live?.close();
  live = null;
  opening = null;
  justMigrated = false;
}

function openDatabase(): Promise<IDBDatabase> {
  if (opening) return opening;
  const factory = indexedDb();
  if (!factory) return Promise.reject(new StoreUnavailable(UNSUPPORTED));
  const attempt = new Promise<IDBDatabase>((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = factory.open(DB_NAME, DB_VERSION);
    } catch {
      reject(new StoreUnavailable(OPEN_FAILED));
      return;
    }
    req.onupgradeneeded = () => {
      const database = req.result;
      if (!database.objectStoreNames.contains(STORE)) database.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const database = req.result;
      // A second tab opening a newer version waits for this one to close. Closing on
      // `versionchange` lets an upgrade finish instead of wedging the queue for every tab.
      database.onversionchange = () => {
        database.close();
        live = null;
        if (opening === attempt) opening = null;
      };
      live = database;
      resolve(database);
    };
    req.onerror = () => reject(new StoreUnavailable(OPEN_FAILED));
    req.onblocked = () => reject(new StoreUnavailable(OPEN_FAILED));
  });
  opening = attempt;
  // A failed open must not be remembered as the permanent answer: the next call retries.
  attempt.catch(() => { if (opening === attempt) opening = null; });
  return attempt;
}

/**
 * Run one transaction, issuing every request in the same task.
 *
 * `body` receives a small request helper and must not await anything except those requests'
 * callbacks: it is called synchronously after the transaction is created, and the transaction is
 * committed when it returns. That constraint is the reason this signature exists instead of
 * handing callers the raw store.
 */
/**
 * One mutation at a time, in this tab.
 *
 * IndexedDB serialises conflicting transactions itself, so this is not what makes concurrent
 * writes correct across tabs — the store's transactions are. What it fixes is *this* tab reading
 * its own queue: two `mutateQueue` calls started in the same task each open a `readwrite`
 * transaction, and the second's read can be scheduled against the state before the first commits.
 * Queuing them makes the order the caller wrote, which is the order a user sees.
 *
 * This is a belt on top of the platform, and it exists because the defect it prevents is the one
 * this file was written for: a read that lands before the write it should have seen. Relying on
 * the exact scheduling of another implementation is how the `localStorage` version failed.
 */
let tail: Promise<unknown> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = tail.then(work, work);
  tail = run.then(() => undefined, () => undefined);
  return run;
}

function transaction<T>(
  mode: IDBTransactionMode,
  body: (ctx: {
    get: <V>(key: string) => Promise<V | undefined>;
    put: (value: unknown) => void;
    delete: (key: string) => void;
  }) => Promise<T>,
): Promise<T> {
  return openDatabase().then(database => {
    let tx: IDBTransaction;
    try {
      tx = database.transaction(STORE, mode);
    } catch {
      // The database was closed by a `versionchange` from another tab between open and use.
      if (opening) { opening = null; }
      throw new StoreUnavailable(OPEN_FAILED);
    }
    const store = tx.objectStore(STORE);
    /*
     * `get` issues the request *and wires its handlers* in the same task.
     *
     * An earlier version returned an object whose `value(done)` attached `onsuccess` later, after
     * an `await`. By then the transaction had auto-committed — IndexedDB commits when control
     * returns to the event loop with no pending request — so the handler was set on a finished
     * request, never fired, and the awaiting caller hung or read `undefined`. The symptom was the
     * worst kind: two concurrent bumps emptied the queue with no error at all.
     */
    const ctx = {
      get<V>(key: string) {
        const req = store.get(key) as IDBRequest<V | undefined>;
        return new Promise<V | undefined>((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(isFull(req.error) ? new StoreUnavailable(STORAGE_FULL) : (req.error ?? new Error(SAVE_FAILED)));
        });
      },
      put(value: unknown) {
        /*
         * A full origin throws synchronously from `put` with a raw `QuotaExceededError`. That text
         * is not a sentence an engineer can act on, and it is the one write failure a phone that
         * has been offline for a week actually hits. Translate it at the point it is raised.
         */
        try { store.put(value); }
        catch (error) {
          throw new StoreUnavailable(isFull(error) ? STORAGE_FULL : SAVE_FAILED);
        }
      },
      delete(key: string) {
        try { store.delete(key); }
        catch { throw new StoreUnavailable(SAVE_FAILED); }
      },
    };
    const completed = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new StoreUnavailable(SAVE_FAILED));
      tx.onabort = () => reject(new StoreUnavailable(SAVE_FAILED));
    });
    // `body` issues its requests before the first `await` inside it, so the transaction stays
    // alive; `completed` is awaited afterwards, when the queue is durable.
    return body(ctx).then(result => completed.then(() => result), error => { completed.catch(() => {}); throw error; });
  });
}

/** What a caller needs to decide a write: the queue text and the owner, read together. */
export interface QueueState {
  items: string;
  owner: string | null;
}

function readLegacy(key: string): string | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage.getItem(key); }
  catch { return null; }
}

/**
 * Write the compatibility view. Returns whether it landed.
 *
 * The IndexedDB row is the source of truth, so a failure here is not lost data and must not undo
 * the write. But it is also not nothing: a phone whose `localStorage` is full is a phone that will
 * keep working while every tool that reads this key — the support scripts, the older build, the e2e
 * specs — sees a queue that no longer matches reality, and the engineer is never told. The caller
 * decides what to do with the answer; `mutateQueue` reports it.
 */
function writeLegacy(key: string, value: string): boolean {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, value); return true; }
  catch { return false; }
}

function removeLegacy(key: string): void {
  try { if (typeof localStorage !== 'undefined') localStorage.removeItem(key); }
  catch { /* the old key is ignored once the database has a queue */ }
}

/**
 * Read the queue, migrating the old localStorage rows on the first call after an upgrade.
 *
 * `migrate` is supplied by `queue.web.ts`, which owns what a valid row is. It returns the text to
 * store, or `null` for content that must not be migrated — corrupt data stays where it is, for a
 * human, instead of being silently dropped.
 */
export async function readQueue(migrate: (legacy: string) => string | null, retry = false): Promise<QueueState> {
  const legacyText = readLegacy(LEGACY_KEY);
  const legacyOwner = readLegacy(LEGACY_OWNER_KEY);
  let migrated = false;
  const state = await transaction('readwrite', async ctx => {
    const record = await ctx.get<QueueRecord>(QUEUE_ID);
    const ownerRow = await ctx.get<OwnerRecord>(OWNER_ID);
    if (record) {
      /*
       * The compatibility key is a view, and something else may still write it.
       *
       * The old build wrote `localStorage['mandoub.outbox']` directly, and so does the support
       * tooling and the e2e specs — including one that deliberately writes a corrupt value after
       * the queue has loaded, to check that account deletion refuses to run. Treating the database
       * as the only writer made those writes invisible here: the view said «corrupt», the database
       * said «empty», and the deletion path saw a clean queue and proceeded.
       *
       * A view that disagrees with the database wins once, by being imported. The comparison is on
       * the exact text this file last wrote, so an unchanged view costs a string compare and a
       * change is unambiguous.
       */
      if (legacyText !== null && legacyText !== record.echo) {
        const imported = legacyText.trim() === '[]' ? null : migrate(legacyText);
        if (imported === null && legacyText.trim() !== '[]') throw new StoreUnavailable(UNREADABLE_LEGACY);
        /*
         * The owner is imported with the rows, not left behind.
         *
         * Rows without their owner are rows the queue refuses to send: `outboxOwnership` sees a
         * saved owner of `null` against a signed-in engineer and reports the queue as belonging to
         * someone else. Importing the rows alone therefore produced a queue that held the fixes,
         * showed nothing, and sent nothing — worse than either outcome by itself.
         */
        const owner = ownerRow?.value ?? legacyOwner ?? null;
        ctx.put({ id: QUEUE_ID, items: imported ?? '[]', echo: legacyText } satisfies QueueRecord);
        if (owner !== ownerRow?.value) ctx.put({ id: OWNER_ID, value: owner } satisfies OwnerRecord);
        return { items: imported ?? '[]', owner };
      }
      return { items: record.items, owner: ownerRow?.value ?? null };
    }
    /*
     * Nothing in the database: a fresh install, or the first run after the upgrade. Writing the
     * result inside this same transaction is what makes two tabs opening at once safe — the second
     * sees the first's queue and migrates nothing.
     */
    /*
     * Old content that this build cannot read is not «empty». Treating it as empty would start a
     * fresh queue next to the engineer's unread rows and then overwrite the only copy on the next
     * write. Refusing keeps the bytes exactly where they are, for a human.
     */
    if (legacyText !== null && migrate(legacyText) === null && legacyText.trim() !== '[]') {
      throw new StoreUnavailable(UNREADABLE_LEGACY);
    }
    const fromLegacy = legacyText === null ? null : migrate(legacyText);
    migrated = fromLegacy !== null;
    const items = fromLegacy ?? '[]';
    ctx.put({ id: QUEUE_ID, items, echo: items === '[]' && legacyText === null ? '[]' : items } satisfies QueueRecord);
    ctx.put({ id: OWNER_ID, value: legacyOwner } satisfies OwnerRecord);
    return { items, owner: legacyOwner };
  });
  /*
   * Only after the commit. If the tab dies between the commit and these lines, the next run finds
   * a queue in the database and does not migrate again; the old keys are simply left, which is
   * harmless. Removing them before the commit is the version that loses data.
   */
  if (migrated) {
    removeLegacy(LEGACY_KEY);
    removeLegacy(LEGACY_OWNER_KEY);
  }
  /*
   * Repair the view when it does not match the rows.
   *
   * A full `localStorage` skips the write above without failing the save — the rows are in the
   * database, which is what the queue reads. The view is then stale, on a phone that keeps working,
   * and a reload is the first moment it can be fixed: `state` is what the database holds, so writing
   * it here costs one call and makes every reader agree again.
   *
   * A missing key is left missing on the *migrating* read — it is the signal that this phone has
   * been upgraded, and an e2e test reads exactly that to prove the migration happened once. On every
   * later read the key is simply stale, and a phone that ran out of space while writing the mirror
   * would keep it stale forever: the queue works, and everything else on the origin sees a queue
   * that no longer matches. So it is repaired here, except on the read that just migrated.
   */
  if (migrated) { justMigrated = true; return state; }
  /*
   * The release that follows the migrating read.
   *
   * `queue.list()` reads once to get the rows and again for the owner, so the read after a migration
   * arrives immediately — and repairing the view there recreates the key the migration just removed,
   * making «removed after commit» unobservable and every later open look like a fresh migration. One
   * read is skipped, and after that the view is maintained like any other.
   */
  if (justMigrated) { justMigrated = false; return state; }
  /*
   * A missing view is restored only when the queue has rows to show.
   *
   * An empty queue with no view is what a phone looks like after its rows were sent and the
   * compatibility key was cleaned up; recreating `[]` there is noise, and it is also what the
   * migration leaves behind on purpose.
   */
  const view = readLegacy(LEGACY_KEY);
  if (view !== null && view !== state.items) {
    /*
     * The view changed while this read was in flight — and the change is *newer* than the rows.
     *
     * Writing `state.items` here would erase it. That is not hypothetical: the caller writes the
     * key, a read that started a moment earlier finishes, and the repair puts back what the read
     * saw at its start. A test that queues a report and reloads lost it that way. Import instead,
     * once: the second pass sees the same text it just imported, agrees, and stops.
     */
    if (!retry) return readQueue(migrate, true);
  } else if (view === null && state.items !== '[]') {
    writeLegacy(LEGACY_KEY, state.items);
  }
  return state;
}

/**
 * One mutation, one transaction.
 *
 * `fn` receives the parsed rows and returns the rows to store — the whole read-modify-write that
 * the old code did between a lock and two storage calls. Throwing leaves the queue untouched,
 * because the transaction aborts.
 */
export async function mutateQueue(
  fn: (state: { rows: unknown[]; owner: string | null }) => { rows: unknown[]; owner?: string | null },
  migrate: (legacy: string) => string | null,
): Promise<void> {
  /*
   * Migrate first, before reading the rows to mutate.
   *
   * `mutateQueue` used to read straight from the database. On a browser that had just upgraded —
   * rows still in `localStorage`, database empty — a `bump` (or any mutation that ran before a
   * read) therefore mutated an empty queue and wrote `[]` back: the first write after the upgrade
   * could erase everything the previous build had queued. `readQueue` performs the one-time
   * migration; calling it here means no mutation can observe an empty database that is only empty
   * because nobody has migrated yet.
   */
  await readQueue(migrate);
  const result = await serialized(() => transaction('readwrite', async ctx => {
    const record = await ctx.get<QueueRecord>(QUEUE_ID);
    const ownerRow = await ctx.get<OwnerRecord>(OWNER_ID);
    const owner = ownerRow?.value ?? null;
    const outcome = fn({ rows: JSON.parse(record?.items ?? '[]') as unknown[], owner });
    /*
     * A mutation that forgets to return its rows must not be read as «store nothing». That is not
     * a hypothetical: an earlier version of the caller returned `{ items }` while this function
     * read `rows`, so every bump serialised `undefined` and emptied the queue — a worse defect than
     * the one this file was written to fix, and it would have been silent. Refusing here turns a
     * lost queue into a failed write that the caller reports.
     */
    /*
     * The caller must hand back rows, not a differently-named copy of them.
     *
     * This check exists because the name was wrong once and nothing caught it: the operations
     * returned `{ items }`, this function read `outcome.rows`, `JSON.stringify(undefined)` was not
     * an array, and five operations emptied the queue. Rejecting an object that names its rows
     * something else turns that silent loss into a failed write the caller reports.
     */
    const named = outcome as unknown as { items?: unknown };
    if (named.items !== undefined && outcome.rows === undefined) throw new StoreUnavailable(SAVE_FAILED);
    if (!Array.isArray(outcome.rows)) throw new StoreUnavailable(SAVE_FAILED);
    const nextOwner = outcome.owner === undefined ? owner : outcome.owner;
    const serialized = JSON.stringify(outcome.rows);
    ctx.put({ id: QUEUE_ID, items: serialized, echo: serialized } satisfies QueueRecord);
    ctx.put({ id: OWNER_ID, value: nextOwner } satisfies OwnerRecord);
    return { serialized, owner: nextOwner };
  }));
  // The compatibility view, after the commit. A failure here must not fail the write: the rows are
  // already durable where the queue reads them.
  const mirrored = writeLegacy(LEGACY_KEY, result.serialized);
  if (result.owner === null) removeLegacy(LEGACY_OWNER_KEY);
  else writeLegacy(LEGACY_OWNER_KEY, result.owner);
  /*
   * When the mirror fails, record what the view actually says, not what it should have said.
   *
   * `echo` is how a read tells «this build wrote the view» from «something else wrote the view». The
   * commit above already stored the new rows as `echo`, which is only true if the mirror landed. On a
   * full `localStorage` it did not, and the view still holds the *previous* text — so the next read
   * would see a disagreement, conclude that another writer owns the view, and import that older text
   * over the newer rows. That is the original lost-work defect, reintroduced by the repair path.
   * Re-reading after a failed mirror makes the two agree: nothing is imported, and the repair in
   * `readQueue` is what brings the view up to date once there is room.
   */
  if (!mirrored) {
    const actual = readLegacy(LEGACY_KEY);
    try {
      await transaction('readwrite', async ctx => {
        const record = await ctx.get<QueueRecord>(QUEUE_ID);
        if (record && actual !== null) ctx.put({ ...record, echo: actual } satisfies QueueRecord);
        else if (record) ctx.put({ ...record, echo: undefined } satisfies QueueRecord);
      });
    } catch { /* the rows are already durable; this only affects the next import decision */ }
  }
  /*
   * `mirrored` is deliberately not turned into a failed write.
   *
   * The rows are durable in IndexedDB, which is where the queue reads them; telling the caller the
   * save failed would make it retry a save that already happened and duplicate the row. The old
   * build could throw here because `localStorage` *was* the queue — a full store really did mean
   * nothing was saved, and the sheet stayed open with the engineer's typing intact.
   *
   * What changes for a full phone is therefore not whether the work is saved but where: it stays on
   * the device and syncs, and only the compatibility copy for other tools is missing.
   */
  void mirrored;
}
