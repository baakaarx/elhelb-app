import { verifiedOwnerToken, checkInVisit, checkOutVisit, createOrder, pushLocations, sendDailyReport, sendReport, type CheckOutBody } from './api';
import { createQueue, type Outbox } from './queue';
import { replayLocationOutbox } from './locationQueue';
import { replayOutboxActions } from './outboxReplay';
import { outboxOwnership } from './outboxOwnership';
import { createOutboxRunner } from './outboxRunner';
import { createReplayBackoff } from './replayBackoff';
import { deliverOrderSafely, type OrderDelivery } from './orderDelivery';
import { deliverReportSafely, type ReportDelivery } from './reportDelivery';
import { deliverVisitSafely, type VisitDelivery } from './visitDelivery';
import { deliverCheckoutSafely, type CheckoutDelivery } from './checkoutDelivery';
import { outboxCounts as countOutbox } from './outboxCounts';
import { getActiveUserId, getOutboxOwner, getGpsSaveWarning, hasActiveOfflineSession, setGpsSaveWarning, setActiveUserId } from './storage';
import type { DailyReportInput, GeoPoint, OutboxItem, ReportInput, VisitInput } from './types';

let queuePromise: Promise<Outbox> | null = null;
let activeUserId: string | null = null;
const outbox = () => (queuePromise ??= createQueue());

/**
 * The outbox is shared by the installation, not by the signed-in account. Remember which account
 * owns its pending rows so a session expiry followed by another engineer's login cannot upload the
 * first engineer's reports under the second engineer's name.
 */
/**
 * What the engineer can do about each refusal, in his words.
 *
 * The server has always named its reason and the phone kept only the count, so the screen said «a
 * point the server did not accept» — true, actionable by nobody. The three causes need three
 * different responses, and one of them is a ten-second fix in the phone's settings.
 */
function explainRefusedPoints(reasons: Array<{ code: string; count: number }>): string {
  const why = (code: string): string => {
    switch (code) {
      case 'LOCATION_OUTSIDE_SHIFT':
        return 'وقتها خارج الوردية — الوردية اتقفلت قبل كده، فالمكتب لازم يراجع توقيت الإغلاق.';
      case 'LOCATION_IMPLAUSIBLE':
        return 'المسافة بينها وبين النقطة اللي قبلها مستحيلة في الوقت ده — غالبًا قفزة GPS وقت دخول نفق أو برج.';
      case 'LOCATION_PINNED_PROVIDER':
        return 'نفس الإحداثيات بالظبط مع كل قراءة في الدفعة — ده شكل موقع مزيّف أو محاكي، والسيرفر بيرفضه.';
      case 'LOCATION_ID_CONFLICT':
        return 'نفس رقم النقطة اتبعت قبل كده بإحداثيات مختلفة.';
      case 'LOCAL_UNREADABLE':
        return 'البيانات المحفوظة على الهاتف تالفة ومش قابلة للقراءة.';
      case 'CLOCK_SKEW':
        return 'ساعة الهاتف متقدمة عن السيرفر — فعّل «الوقت التلقائي» في إعدادات الهاتف.';
      default:
        return 'سبب غير معروف.';
    }
  };
  return reasons.map(r => `${r.count} × ${why(r.code)}`).join(' ');
}

export async function activateOutboxUser(userId: string): Promise<void> {
  activeUserId = userId;
  await setActiveUserId(userId);
  await outbox();
}
export async function deactivateOutboxUser(): Promise<void> {
  activeUserId = null;
  await setActiveUserId(null);
}

async function ownerForCurrentSession(): Promise<string | null> {
  return activeUserId ?? await getActiveUserId();
}
async function addOutboxItem(kind: OutboxItem['kind'], payload: unknown, requestedOwnerId?: string): Promise<void> {
  const queue = await outbox();
  const ownerId = requestedOwnerId ?? await ownerForCurrentSession();
  if (!ownerId) throw new Error('انتهت الجلسة؛ سجّل الدخول من جديد قبل حفظ بيانات للمزامنة.');
  if (!await hasActiveOfflineSession(ownerId)) throw new Error('انتهت مدة الجلسة؛ لا يمكن حفظ بيانات جديدة قبل الاتصال بالإنترنت وتسجيل الدخول.');
  await queue.addOwned(kind, payload, ownerId, await getOutboxOwner());
}

// Keep a warning even after space becomes available: the failed fix cannot be reconstructed.
// Memory is a fallback if even the separate warning store cannot be written.
let gpsSaveFailure = false;
export async function hasGpsSaveFailure(): Promise<boolean> { return gpsSaveFailure || (await getGpsSaveWarning()) === '1'; }
export async function acknowledgeGpsSaveFailure(): Promise<void> { gpsSaveFailure = false; await setGpsSaveWarning(null); }
/** Locations are batched so one offline flap does not create a burst of requests. */
export async function enqueueLocation(point: GeoPoint, ownerId: string) {
  try { await addOutboxItem('location', point, ownerId); }
  catch (error) { gpsSaveFailure = true; await setGpsSaveWarning('1'); throw error; }
}
export async function enqueueReport(report: ReportInput, userId?: string) { await addOutboxItem('report', report, userId); }
export async function enqueueDailyReport(report: DailyReportInput, userId?: string) { await addOutboxItem('daily-report', report, userId); }
/**
 * A visit typed in a field with no signal. It is queued with the moment it happened, because by
 * the time the phone gets a bar the server's clock no longer says anything true about it.
 */
export async function enqueueVisitCheckIn(visit: VisitInput & { recordedAt: number }, userId?: string) { await addOutboxItem('visit-checkin', visit, userId); }
export async function enqueueVisitCheckOut(visitId: string, body: CheckOutBody & { recordedAt: number }, userId?: string) {
  // The `id` is the queue key only; it is never part of the body the server sees.
  await addOutboxItem('visit-checkout', { id: `checkout:${visitId}`, visitId, body }, userId);
}
/**
 * An order agreed in a yard with two bars of signal. It carries its own uuid from the start — the
 * server treats a replay of that id as the same order — so retrying a send can never double a
 * quantity the office already priced.
 */
export async function enqueueOrder(order: import('./types').OrderInput & { recordedAt: number }, userId?: string) {
  await addOutboxItem('order', order, userId);
}

/** Inspect after deletion; never erase work that may have arrived during the request. */
export async function countPendingOutbox(): Promise<number> {
  return (await (await outbox()).snapshot(await getOutboxOwner(), 0)).count;
}

/** Fast local ownership check used before opening or resuming a shift; it does no network work. */
export async function outboxOwnerStatus(userId: string | null): Promise<{ blockedByOwner: boolean; notice?: string }> {
  const queue = await outbox();
  const ownership = outboxOwnership(await queue.owner(await getOutboxOwner()), userId, await queue.count());
  return ownership.allowed ? { blockedByOwner: false } : { blockedByOwner: true, notice: ownership.notice };
}

/**
 * What this phone is still holding, for the office to see.
 *
 * `rejected` counts rows the server refused permanently: they will not be retried on their own and
 * somebody has to look at them. `pending` counts the rest. GPS points are excluded — there can be
 * thousands of them and they are the normal state of a phone that has been out of coverage, so
 * counting them would make every offline hour look like an incident.
 */
/** Delegates to `outboxCounts`, which can be tested without a native runtime. */
export const outboxCounts = (userId: string | null) => countOutbox(outbox, getOutboxOwner, userId);

/** Local visits remain actionable until their start and result have reached the server. */
export async function queuedVisitState(userId: string): Promise<{ starts: Array<VisitInput & {recordedAt:number}>; finished: string[] }> {
  const queue = await outbox();
  const snapshot = await queue.snapshot(await getOutboxOwner(), 0);
  if (!outboxOwnership(snapshot.owner, userId, snapshot.count).allowed) return { starts: [], finished: [] };
  const items = snapshot.items;
  const starts: Array<VisitInput & {recordedAt:number}> = [], finished: string[] = [];
  for (const item of items) {
    try {
      const value = JSON.parse(item.payload);
      if (item.kind === 'visit-checkin' && value && typeof value.id === 'string' && typeof value.customerId === 'string' && value.location && typeof value.recordedAt === 'number') starts.push(value);
      if (item.kind === 'visit-checkout' && typeof value?.visitId === 'string') finished.push(value.visitId);
    } catch { /* replay reports the corrupt row and leaves it untouched */ }
  }
  return { starts, finished };
}

/**
 * `notice` carries a message the engineer has to act on (today: the phone clock is ahead, so
 * the server refuses every fix). It is not an error of ours — nothing is lost — so the caller
 * shows it and keeps the queue intact instead of splitting and dropping the batches.
 */
export interface FlushResult {
  sent: number; pending: number; pendingVisits: number; pendingOrders: number; notice?: string;
  /** A non-empty queue belongs to another account (or has no recoverable owner). */
  blockedByOwner?: boolean;
}

const runOutbox = createOutboxRunner<FlushResult | OrderDelivery | ReportDelivery | VisitDelivery | CheckoutDelivery>();
const replayBackoff = createReplayBackoff();

/** Persist a visit before sending and serialize the first attempt with this runtime's replay. */
export function sendVisitWithOutbox(visit: VisitInput, userId: string): Promise<VisitDelivery> {
  const recordedAt = Date.now();
  return runOutbox(`visit:${visit.id}`, async () => {
    const queue = await outbox();
    // Include even unreadable visit rows: opening another while they remain is not safe.
    if ((await queue.listForReplay(0)).some(item => item.kind === 'visit-checkin' || item.kind === 'visit-checkout')) {
      throw new Error('هناك زيارة محفوظة تنتظر المزامنة؛ أكملها أو زامنها قبل بدء زيارة أخرى.');
    }
    return deliverVisitSafely(visit, {
      save: payload => enqueueVisitCheckIn(payload, userId),
      send: async payload => checkInVisit(payload, await verifiedOwnerToken(userId)),
      remove: id => queue.remove(id),
    }, recordedAt);
  }) as Promise<VisitDelivery>;
}

/** Preserve a checkout before sending and serialize it with this runtime's outbox replay. */
export function sendCheckoutWithOutbox(visitId: string, body: CheckOutBody & { requestId: string; requestCapturedAt: number }, userId: string): Promise<CheckoutDelivery> {
  return runOutbox(`checkout:${visitId}`, async () => {
    const queue = await outbox();
    const items = await queue.listForReplay(0);
    if (items.some(item => item.key === `checkout:${visitId}`)) throw new Error('نتيجة الزيارة محفوظة بالفعل وتنتظر المزامنة؛ لا تكررها.');
    const pendingCheckIn = items.some(item => {
      if (item.kind !== 'visit-checkin') return false;
      try { const value = JSON.parse(item.payload); return !value || typeof value.id !== 'string' || !value.id.trim() || value.id === visitId; }
      catch { return true; }
    });
    return deliverCheckoutSafely(visitId, body, {
      save: (id, value) => enqueueVisitCheckOut(id, value, userId),
      send: async (id, value) => checkOutVisit(id, value, await verifiedOwnerToken(userId)),
      remove: key => queue.remove(key),
      reject: key => queue.reject(key),
    }, pendingCheckIn);
  }) as Promise<CheckoutDelivery>;
}

/** Serialize initial report sends with replay; ownership is verified before any upload. */
export function sendReportWithOutbox(report: ReportInput | DailyReportInput, kind: 'report' | 'daily-report', userId: string): Promise<ReportDelivery> {
  return runOutbox(`report:${report.id}`, async () => {
    const queue = await outbox();
    return deliverReportSafely(report, {
      save: value => addOutboxItem(kind, value, userId),
      send: async value => {
        const token = await verifiedOwnerToken(userId);
        return kind === 'report' ? sendReport(value as ReportInput, token) : sendDailyReport(value as DailyReportInput, token);
      },
      remove: id => queue.remove(id),
    });
  }) as Promise<ReportDelivery>;
}

/** Serialize the initial attempt with replays so they cannot remove each other's queued record. */
export function sendOrderWithOutbox(order: import('./types').OrderInput, userId?: string): Promise<OrderDelivery> {
  return runOutbox(`order:${order.id}`, async () => {
    const queue = await outbox();
    return deliverOrderSafely(order, {
      save: async payload => {
        await enqueueOrder(payload, userId);
      },
      send: async payload => {
        // A visit created offline needs to reach the server before an order referencing it.
        if (payload.visitId && (await queue.listForReplay(0)).some(item => {
          if (item.kind !== 'visit-checkin') return false;
          try { const value = JSON.parse(item.payload); return !value || typeof value.id !== 'string' || !value.id.trim() || value.id === payload.visitId; } catch { return true; }
        })) {
          throw Object.assign(new Error('الزيارة لم تتزامن بعد'), { status: 0 });
        }
        const owner = userId ?? await ownerForCurrentSession();
        if (!owner) throw Object.assign(new Error('سجّل الدخول بالحساب صاحب الطلبية.'), { status: 401 });
        const token = await verifiedOwnerToken(owner);
        return createOrder(payload, token);
      },
      remove: id => queue.remove(id),
    });
  }) as Promise<OrderDelivery>;
}

export function flushOutbox(userId?: string, options: { retryRejected?: boolean } = {}): Promise<FlushResult> {
  const key = `flush:${userId ?? activeUserId ?? 'background'}:${options.retryRejected ? 'manual' : 'automatic'}`;
  return runOutbox(key, () => flushOnce(userId, options.retryRejected === true)) as Promise<FlushResult>;
}

async function flushOnce(requestedUserId?: string, retryRejected = false): Promise<FlushResult> {
  const queue = await outbox();
  const snapshot = await queue.snapshot(await getOutboxOwner(), 200, retryRejected);
  const pendingBefore = snapshot.count;
  const userId = requestedUserId ?? await ownerForCurrentSession();
  if (pendingBefore === 0) {
    return { sent: 0, pending: 0, pendingVisits: 0, pendingOrders: 0 };
  }
  const savedOwner = snapshot.owner;
  const ownership = outboxOwnership(savedOwner, userId, pendingBefore);
  if (!ownership.allowed) {
    const pendingVisits = await queue.count('visit-checkin') + await queue.count('visit-checkout');
    const pendingOrders = await queue.count('order');
    return { sent: 0, pending: pendingBefore, pendingVisits, pendingOrders, notice: ownership.notice, blockedByOwner: true };
  }
  const items = snapshot.items;
  const token = await verifiedOwnerToken(userId!);
  const replay = await replayOutboxActions(items, queue, {
    checkIn: value => checkInVisit(value, token),
    checkOut: (id, value) => checkOutVisit(id, value, token),
    report: value => sendReport(value, token),
    dailyReport: value => sendDailyReport(value, token),
    createOrder: value => createOrder(value, token),
  }, { retryRejected, backoff: replayBackoff, owner: userId! });
  let sent = replay.sent;
  let notice = replay.notice;
  // Even old fixes may belong to a completed shift: let the server verify each one rather than
  // guessing from its age. Rejected points stay saved and do not starve newer points.
  try {
    sent += await replayLocationOutbox(items, queue, points => pushLocations(points, token));
  } catch (error) {
    // The clock is the engineer's to fix, and every fix in the queue is still good.
    if ((error as { code?: string }).code !== 'CLOCK_SKEW') throw error;
    const gpsNotice = (error as Error).message;
    notice = notice ? `${notice} ${gpsNotice}` : gpsNotice;
  }
  const rejectedLocations = await queue.countRejectedLocations();
  if (rejectedLocations) {
    const reasons = await queue.rejectedLocationReasons();
    const gpsNotice = `في ${rejectedLocations} نقطة موقع محفوظة على الهاتف لم يقبلها السيرفر. ${explainRefusedPoints(reasons)} المسار غير مكتمل. لا تمسح بيانات التطبيق؛ يمكن إعادة المحاولة من «مزامنة الآن» بعد إصلاح السبب.`;
    notice = notice ? `${notice} ${gpsNotice}` : gpsNotice;
  }
  const pending = await queue.count();
  const pendingVisits = await queue.count('visit-checkin') + await queue.count('visit-checkout');
  const pendingOrders = await queue.count('order');
  return notice ? { sent, pending, pendingVisits, pendingOrders, notice } : { sent, pending, pendingVisits, pendingOrders };
}
