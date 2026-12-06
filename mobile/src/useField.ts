import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { getSessionGeneration, myCustomers, myProducts, mySummary, myVisits, shiftState, startShift, stopShift } from './api';
import { sendOrderWithOutbox, sendVisitWithOutbox, sendCheckoutWithOutbox, flushOutbox, outboxOwnerStatus, outboxCounts, queuedVisitState, hasGpsSaveFailure, acknowledgeGpsSaveFailure } from './reports';
import { hasBackgroundPermission, hasForegroundPermission, isBackgroundTracking, requestPermissions, startTracking, stopTracking, randomUUID } from './tracking';
import { captureOnce, locationIssueMessage } from './location';
import { confirmShiftState, requireOwnedShift } from './shiftReconciliation';
import { getDeviceId, getDeviceName } from './device';
import { getActiveShift, getOfflineFieldCache, updateOfflineFieldCache } from './storage';
import { offlineCacheAgeText } from './format';
import type { Customer, OrderInput, Product, RepSummary, User, Visit, VisitInput } from './types';

export interface CheckOutInput {
  outcome: string;
  notes: string;
  amount: number | null;
  location: { lat: number; lng: number; accuracy: number | null } | null;
}

export interface FieldBundle {
  summary: RepSummary | null;
  visits: Visit[];
  queuedVisits: { starts: Array<VisitInput & {recordedAt:number}>; finished: string[] };
  pending: number;
  loading: boolean;
  busy: boolean;
  trackingActive: boolean;
  /** An actionable message from the sync loop (e.g. the phone clock is ahead of the server). */
  syncNotice: string;
  gpsSaveNotice: string;
  acknowledgeGpsNotice: () => Promise<void>;
  /**
   * A visit was kept on the phone because there was no signal. It is not an error — nothing was
   * lost — but the engineer must know the manager cannot see it yet.
   */
  offlineNotice: string;
  /**
   * How old the copy restored from the phone is — «محفوظ على الهاتف قبل ٦ أيام» — and empty when
   * nothing was restored from the device. Without it a list from Monday and a list from last month
   * looked the same on screen, and the engineer had no way to know what he was acting on.
   */
  restoredAgeNotice: string;
  /**
   * Background tracking is not running while a shift is open, so locations stop the moment the
   * screen locks. Shown as a persistent warning — this used to fail silently and the manager
   * only found out from a stale signal.
   */
  backgroundNotice: string;
  /**
   * The engineer's own slice of the company's customer book, plus the note that explains when it is
   * not fresh.
   *
   * A visit is booked on one of these rows, so the sheet cannot simply refuse to open with no
   * network: an engineer who loaded his list at the office must still be able to record a visit in a
   * farm with two bars. The list is kept in owner-scoped secure storage for the existing session's
   * lifetime, and `customersNotice` says it is a cached copy rather than pretending it is current.
   */
  customers: Customer[];
  customersLoading: boolean;
  customersNotice: string;
  /** Called when the check-in sheet opens, and once when a shift starts (the moment we know there is signal). */
  loadCustomers: () => Promise<void>;
  /**
   * قائمة الأصناف، بنفس طريقة التحزين اللي فوق: آخر نسخة ناجحة في الذاكرة علشان «إحنا بنبيع العبوة دي
   * ولا لأ» يتقال في الميدان من غير شبكة. الأسعار مش هنا أصلًا — السيرفر ما بيبعتش `prices` لجلسة مهندس.
   */
  products: Product[];
  productsLoading: boolean;
  productsNotice: string;
  loadProducts: () => Promise<void>;
  error: string;
  clearError: () => void;
  refresh: () => Promise<void>;
  beginShift: (options: { background: boolean }) => Promise<void>;
  resumeTracking: (options: { background: boolean }) => Promise<void>;
  finishShift: () => Promise<void>;
  checkIn: (input: VisitInput) => Promise<void>;
  /**
   * `'sent'` only when the server confirmed the result. `'queued'` means the phone holds it —
   * offline, session expired, or the office refused it — and the caller must say so instead of
   * closing the sheet as if the visit were finished.
   */
  checkOut: (id: string, input: CheckOutInput) => Promise<'sent' | 'queued'>;
  /** ابعث الطلبية — أو احفظها على الهاتف تبعت لوحدها، بنفس طابور الزيارة بالظبط. */
  submitOrder: (input: OrderInput) => Promise<'sent' | 'queued'>;
}

/** Shown in the consent sheet when background tracking was asked for but cannot run. */
const BACKGROUND_PERMISSION_MESSAGE = 'لم يتم منح إذن الموقع في الخلفية. فعّل «السماح دائمًا» من إعدادات التطبيق عشان التتبع يشتغل والشاشة مقفولة — أو اقفل خيار «التسجيل في الخلفية» لو مش عايزه.';
const BACKGROUND_START_FAILED = 'تعذر تشغيل تتبع الخلفية. تأكد من إذن الموقع «السماح دائمًا» ومن إن البطارية «بدون قيود» ثم حاول مجددًا.';
/** Persistent warning while a shift is open without background tracking. */
const BACKGROUND_NOTICE = 'تتبع الخلفية مش شغال — الموقع هيقف لما الشاشة تتقفل. فعّل إذن الموقع «السماح دائمًا» من إعدادات التطبيق عشان التتبع يفضل شغال.';

export function useField(user: User | null, onSessionExpired: () => void): FieldBundle {
  const [summary, setSummary] = useState<RepSummary | null>(null);
  const [visits, setVisits] = useState<Visit[]>([]);
  const [queuedVisits, setQueuedVisits] = useState<{ starts: Array<VisitInput & {recordedAt:number}>; finished: string[] }>({starts:[],finished:[]});
  const [pending, setPending] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [trackingActive, setTrackingActive] = useState(false);
  const [error, setError] = useState('');
  const [syncNotice, setSyncNotice] = useState('');
  const [gpsSaveNotice, setGpsSaveNotice] = useState('');
  const checkGpsSaveNotice = useCallback(async () => {
    const failed = await hasGpsSaveFailure();
    if (mounted.current) setGpsSaveNotice(failed ? 'تعذر حفظ بعض نقاط الموقع على الهاتف؛ قد يكون المسار ناقصًا. تأكد من مساحة الهاتف واتصل بالمكتب، ولا تمسح بيانات التطبيق. يمكن إقرار الرسالة من حسابي.' : '');
  }, []);
  const acknowledgeGpsNotice = useCallback(async () => { await acknowledgeGpsSaveFailure(); await checkGpsSaveNotice(); }, [checkGpsSaveNotice]);
  const [offlineNotice, setOfflineNotice] = useState('');
  const [restoredAgeNotice, setRestoredAgeNotice] = useState('');
  const [backgroundNotice, setBackgroundNotice] = useState('');
  const trackingActiveRef = useRef(false);
  // A cached shift can start tracking before a newer server state arrives. A boolean alone
  // cannot tell whether the active watcher belongs to the shift currently on screen.
  const trackingShiftRef = useRef<string | null>(null);
  const mounted = useRef(true);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customersLoading, setCustomersLoading] = useState(false);
  const [customersNotice, setCustomersNotice] = useState('');
  /** Kept beside the state so a failed refresh can ask «is there anything to fall back to?» without re-creating the callback. */
  const customersRef = useRef<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [productsLoading, setProductsLoading] = useState(false);
  const [productsNotice, setProductsNotice] = useState('');
  const productsRef = useRef<Product[]>([]);
  /** Same reason as the customer list: a second engineer on this phone must not inherit the first one's. */
  const productsOwnerRef = useRef<string | null>(null);
  /** Whose list is currently in memory: a second engineer on this phone must never see the first one's. */
  const listOwnerRef = useRef<string | null>(null);
  const customerRequestRef = useRef(0);
  const productRequestRef = useRef(0);
  const refreshRequestRef = useRef(0);
  const currentUserId = useRef(user?.id ?? null);
  currentUserId.current = user?.id ?? null;
  const writeCustomers = useCallback((next: Customer[]) => {
    customersRef.current = next;
    setCustomers(next);
  }, []);
  const writeProducts = useCallback((next: Product[]) => {
    productsRef.current = next;
    setProducts(next);
  }, []);
  const refreshQueuedVisits = useCallback(async () => {
    if (!user?.id) return;
    const value = await queuedVisitState(user.id);
    if (mounted.current && currentUserId.current === user.id) setQueuedVisits(value);
  }, [user?.id]);
  const pendingVisitNotice = (visits: number, orders: number) => [
    visits > 0 ? `هناك ${visits} زيارة محفوظة على الهاتف ولم نتأكد من وصولها للسيرفر بعد.` : '',
    orders > 0 ? `هناك ${orders} طلبية محفوظة على الهاتف ولم نتأكد من وصولها للمكتب بعد.` : '',
  ].filter(Boolean).join(' ');
  /**
   * True while one sync tick is still running.
   *
   * Four requests per refresh on a slow field connection can take longer than the 15-second
   * interval, so a second tick used to start on top of the first: two answers raced to set the
   * same state (an older summary could overwrite a newer one) and the phone kept twice the
   * requests going while the tower was weak. The timer now skips a tick instead of piling up.
   */
  const syncing = useRef(false);

  useEffect(() => () => { mounted.current = false; }, []);
  useEffect(() => { trackingActiveRef.current = trackingActive; }, [trackingActive]);

  const refresh = useCallback(async () => {
    if (!user || currentUserId.current !== user.id) return;
    const generation = getSessionGeneration(), request = ++refreshRequestRef.current;
    const isCurrent = () => mounted.current && currentUserId.current === user.id
      && getSessionGeneration() === generation && refreshRequestRef.current === request;
    try {
      /*
       * The three requests start together.
       *
       * The counts are read *inside* the `Promise.all` rather than before it, because awaiting them
       * first put a storage read — the outbox snapshot, which walks the queue — in front of the
       * session poll on every single refresh. That is the call that decides whether the session is
       * still alive; making it wait for a queue read delays the answer the app depends on, and a
       * session that has already expired stays on screen while the phone counts its own rows.
       *
       * `undefined` when the queue cannot be read: the request then carries no counts at all and the
       * office reads «unknown» rather than «nothing to send». See `outboxCounts`.
       */
      const [state, nextSummary, nextVisits] = await Promise.all([
        outboxCounts(user.id).then(counts => shiftState(counts ?? undefined)),
        mySummary(),
        myVisits(),
      ]);
      if (!isCurrent()) return;
      const locallyActive = !!(await getActiveShift());
      if (!isCurrent()) return;
      // Recheck the session before retrying and before any tracking or storage side effects.
      const confirmed = await confirmShiftState(state.shift, locallyActive, () => {
        if (!isCurrent()) throw new Error('الطلب يخص جلسة سابقة.');
        return shiftState();
      }, () => new Promise(resolve => setTimeout(resolve, 900)));
      if (!isCurrent()) return;
      if (confirmed.closed) {
        let stopUncertain = false;
        await stopTracking(isCurrent).catch(() => { stopUncertain = true; });
        if (!isCurrent()) return;
        trackingShiftRef.current = null;
        setTrackingActive(false);
        setError(stopUncertain
          ? 'الوردية اتقفلت، لكن تعذر تأكيد إيقاف الموقع على الهاتف. أوقف الموقع من إعدادات الهاتف واطلب المساعدة.'
          : 'الوردية اتقفلت على الحساب من السيرفر. ابدأ وردية جديدة عشان تسجيل الموقع يرجع.');
      }
      if (!isCurrent()) return;
      const cachedSummary = { ...(nextSummary ?? {}), shift: confirmed.shift } as RepSummary;
      const cachedVisits = Array.isArray(nextVisits.visits) ? nextVisits.visits : [];
      setRestoredAgeNotice('');
      setSummary(cachedSummary);
      setVisits(cachedVisits);
      void updateOfflineFieldCache(user.id, { summary: cachedSummary, visits: cachedVisits })
        .catch(error => console.warn('[offline] could not save field summary', error));
    } catch (e) {
      if (!isCurrent()) return;
      const status = (e as { status?: number }).status ?? 0;
      if (status === 401) { onSessionExpired(); return; }
      setError((e as Error).message);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [user, onSessionExpired]);

  /**
   * The engineer's slice of the company's customer book — the list a visit is booked from.
   *
   * Asked for when the check-in sheet opens and when a shift starts, never on the 15-second tick: the
   * book changes when the office edits it, not while a man is driving, and a field connection should
   * not pay for it every quarter-minute.
   */
  const loadCustomers = useCallback(async () => {
    if (!user || currentUserId.current !== user.id) return;
    const request = ++customerRequestRef.current;
    const generation = getSessionGeneration();
    const isCurrent = () => mounted.current && customerRequestRef.current === request && currentUserId.current === user.id && getSessionGeneration() === generation;
    if (listOwnerRef.current !== user.id) {
      listOwnerRef.current = user.id;
      writeCustomers([]);
      setCustomersNotice('');
    }
    setCustomersLoading(true);
    try {
      const res = await myCustomers();
      if (!isCurrent()) return;
      writeCustomers(res.customers);
      setCustomersNotice('');
      void updateOfflineFieldCache(user.id, { customers: res.customers })
        .catch(error => console.warn('[offline] could not save customer book', error));
    } catch (e) {
      if (!isCurrent()) return;
      const status = (e as { status?: number }).status ?? 0;
      if (status === 401) { onSessionExpired(); return; }
      // Answering an unreachable server with an empty list would tell the engineer he has no
      // customers, when the office gave him twenty. Keep the last good copy and say it is not fresh.
      setCustomersNotice(customersRef.current.length
        ? 'القائمة المعروضة من آخر اتصال — لو المكتب ضاف عميل أو نقل واحد، هتظهر أول ما الشبكة ترجع.'
        : `تعذر تحميل قائمة العملاء. ${(e as Error).message || ''}`.trim());
    } finally {
      if (isCurrent()) setCustomersLoading(false);
    }
  }, [onSessionExpired, user, writeCustomers]);

  /**
   * The catalogue, read the same way as the customer book: the last good copy stays available during
   * the still-valid session when the network is gone, with a notice that it may be stale.
   */
  const loadProducts = useCallback(async () => {
    if (!user || currentUserId.current !== user.id) return;
    const generation = getSessionGeneration(), request = ++productRequestRef.current;
    const isCurrent = () => mounted.current && currentUserId.current === user.id && getSessionGeneration() === generation && productRequestRef.current === request;
    if (productsOwnerRef.current !== user.id) {
      productsOwnerRef.current = user.id;
      writeProducts([]);
      setProductsNotice('');
    }
    setProductsLoading(true);
    try {
      const res = await myProducts();
      if (!isCurrent()) return;
      const nextProducts = Array.isArray(res.products) ? res.products : [];
      writeProducts(nextProducts);
      setProductsNotice('');
      void updateOfflineFieldCache(user.id, { products: nextProducts })
        .catch(error => console.warn('[offline] could not save product catalogue', error));
    } catch (e) {
      if (!isCurrent()) return;
      const status = (e as { status?: number }).status ?? 0;
      if (status === 401) { onSessionExpired(); return; }
      setProductsNotice(productsRef.current.length
        ? 'القائمة المعروضة من آخر اتصال — أي صنف جديد يضيفه المكتب هيظهر أول ما الشبكة ترجع.'
        : `تعذر تحميل قائمة الأصناف. ${(e as Error).message || ''}`.trim());
    } finally {
      if (isCurrent()) setProductsLoading(false);
    }
  }, [onSessionExpired, user, writeProducts]);

  useEffect(() => {
    if (!user) {
      trackingShiftRef.current = null;
      setTrackingActive(false); setSummary(null); setVisits([]); setQueuedVisits({starts:[],finished:[]}); setBusy(false); setError(''); setGpsSaveNotice('');
      writeCustomers([]); listOwnerRef.current = null; setRestoredAgeNotice('');
      writeProducts([]); productsOwnerRef.current = null;
      return;
    }
    let active = true;
    const generation = getSessionGeneration();
    const isCurrent = () => active && mounted.current && currentUserId.current === user.id && getSessionGeneration() === generation;
    setSummary(null); setVisits([]); writeCustomers([]); writeProducts([]);
    listOwnerRef.current = null; productsOwnerRef.current = null;
    void (async () => {
      try {
        const cached = await getOfflineFieldCache(user.id);
        if (cached && isCurrent()) {
          setSummary(cached.summary);
          setVisits(cached.visits);
          writeCustomers(cached.customers);
          writeProducts(cached.products);
          // The age of what is on screen, said in words. Cleared below the moment a live refresh
          // succeeds, so a successful connection never leaves an «old copy» label behind.
          setRestoredAgeNotice(offlineCacheAgeText(cached.savedAt));
          listOwnerRef.current = user.id;
          productsOwnerRef.current = user.id;
        }
      } catch (error) {
        console.warn('[offline] could not restore field cache', error);
      }
      if (isCurrent()) await refresh();
    })();
    void checkGpsSaveNotice();
    void refreshQueuedVisits().catch(() => undefined);
    const timer = setInterval(() => {
      if (!isCurrent() || syncing.current) return;
      syncing.current = true;
      void (async () => {
        await checkGpsSaveNotice();
        const result = await flushOutbox(user.id).catch(() => {
          if (isCurrent()) setSyncNotice('تعذر قراءة أو مزامنة البيانات المحفوظة على الهاتف. حالة المزامنة غير مؤكدة؛ لا تمسح بيانات التطبيق واطلب المساعدة.');
          return null;
        });
        if (result && isCurrent()) {
          setPending(result.pending);
          // Cleared as soon as the server accepts the fixes again, so a fixed clock does not
          // leave a stale warning pinned to the screen all day.
          setSyncNotice(result.notice ?? '');
          setOfflineNotice(pendingVisitNotice(result.pendingVisits, result.pendingOrders));
        }
        await refreshQueuedVisits().catch(() => undefined);
        // If the OS killed the background service mid-shift, the engineer must know now —
        // not when the manager reports a stale signal.
        if (trackingActiveRef.current && Platform.OS !== 'web') {
          const running = await isBackgroundTracking();
          if (isCurrent()) setBackgroundNotice(running ? '' : BACKGROUND_NOTICE);
        }
        if (isCurrent()) await refresh();
      })().catch(() => undefined).finally(() => { syncing.current = false; });
    }, 15000);
    void flushOutbox(user.id).then(result => {
      void refreshQueuedVisits().catch(() => undefined);
      if (isCurrent()) {
        setPending(result.pending);
        setSyncNotice(result.notice ?? '');
        setOfflineNotice(pendingVisitNotice(result.pendingVisits, result.pendingOrders));
      }
    }).catch(() => { if (isCurrent()) setSyncNotice('تعذر قراءة أو مزامنة البيانات المحفوظة على الهاتف. حالة المزامنة غير مؤكدة؛ لا تمسح بيانات التطبيق واطلب المساعدة.'); });
    return () => { active = false; clearInterval(timer); };
  }, [user, refresh, checkGpsSaveNotice, refreshQueuedVisits, writeCustomers, writeProducts]);

  /**
   * Restart the position watcher for a shift that is already open.
   *
   * The old "resume" button went through the whole start-shift flow: it asked for consent
   * again, waited for a fresh GPS fix and could even open a second shift, so a phone indoors
   * simply could not resume. Now it only re-attaches to the existing shift.
   */
  const resumeTracking = useCallback(async ({ background }: { background: boolean }) => {
    const generation = getSessionGeneration();
    const isCurrent = () => mounted.current && currentUserId.current === user?.id && getSessionGeneration() === generation;
    setBusy(true); setError('');
    try {
      const outboxState = await outboxOwnerStatus(user?.id ?? null);
      if (outboxState.blockedByOwner) throw new Error(outboxState.notice || 'بيانات معلّقة لحساب آخر؛ لا يمكن بدء التتبع قبل حلها.');
      const permission = await requestPermissions(background);
      if (!permission.foreground) throw new Error('لم يتم منح صلاحية الموقع. لا يمكن تشغيل التتبع بدونها.');
      // Asked for background tracking but the phone said no: stop here with a clear reason
      // instead of running foreground-only and dying the moment the screen locks.
      if (background && !permission.background) throw new Error(BACKGROUND_PERMISSION_MESSAGE);
      // Never bind an unverified legacy local shift to a different signed-in account.
      const shift = requireOwnedShift(summary?.shift ?? (await shiftState()).shift, user?.id);
      const tracking = await startTracking(shift.id, { background: background && permission.background, startedAt: Number(shift.started_at), isCurrent, ownerId: user?.id });
      if (!isCurrent()) return;
      if (background && !tracking.backgroundRunning) {
        await stopTracking(isCurrent);
        throw new Error(BACKGROUND_START_FAILED);
      }
      trackingShiftRef.current = shift.id;
      setTrackingActive(true);
      setBackgroundNotice('');
      await refresh();
    } catch (e) { setError((e as Error).message); throw e; }
    finally { setBusy(false); }
  }, [refresh, summary, user?.id]);

  // A closed app or a killed foreground service leaves the shift open but the watcher off.
  // When the app comes back and permission is still granted, re-attach without asking anything.
  useEffect(() => {
    const shift = summary?.shift;
    if (!shift || (trackingActive && trackingShiftRef.current === shift.id) || busy) return;
    let cancelled = false;
    const generation = getSessionGeneration();
    const isCurrent = () => !cancelled && mounted.current && currentUserId.current === user?.id && getSessionGeneration() === generation;
    (async () => {
      const outboxState = await outboxOwnerStatus(user?.id ?? null);
      if (outboxState.blockedByOwner)
        throw new Error(outboxState.notice || 'بيانات معلّقة لحساب آخر؛ لا يمكن استئناف التتبع قبل حلها.');
      if (!(await hasForegroundPermission())) {
        if (trackingActive) throw new Error('إذن الموقع غير متاح؛ تعذر تسجيل الوردية الحالية.');
        return;
      }
      const background = await hasBackgroundPermission();
      if (!isCurrent()) return;
      requireOwnedShift(shift, user?.id);
      const tracking = await startTracking(shift.id, { background, startedAt: Number(shift.started_at), isCurrent, ownerId: user?.id });
      if (isCurrent()) {
        trackingShiftRef.current = shift.id;
        setTrackingActive(true);
        // The shift is already open, so a missing background permission cannot block here —
        // warn persistently instead of going quiet until the screen locks.
        setBackgroundNotice(Platform.OS !== 'web' && !tracking.backgroundRunning ? BACKGROUND_NOTICE : '');
      }
    })().catch(async error => {
      if (!isCurrent()) return;
      // If switching away from an old cached shift failed, do not claim its watcher is tracking
      // the new shift. Stop it and expose any uncertainty about the operating-system service.
      let stopUncertain = false;
      if (trackingActive && trackingShiftRef.current !== shift.id)
        await stopTracking(isCurrent).catch(() => { stopUncertain = true; });
      if (!isCurrent()) return;
      trackingShiftRef.current = null;
      setTrackingActive(false);
      setError(stopUncertain ? 'تعذر تأكيد إيقاف خدمة الموقع. أوقف الموقع من إعدادات الهاتف واطلب المساعدة.'
        : error instanceof Error ? error.message : 'تعذر استئناف تتبع الموقع. راجع إعدادات الهاتف.');
    });
    return () => { cancelled = true; };
  }, [summary?.shift?.id, summary?.shift?.started_at, trackingActive, busy, user?.id]);

  const beginShift = useCallback(async ({ background }: { background: boolean }) => {
    const generation = getSessionGeneration();
    const isCurrent = () => mounted.current && currentUserId.current === user?.id && getSessionGeneration() === generation;
    setBusy(true); setError('');
    try {
      const outboxState = await outboxOwnerStatus(user?.id ?? null);
      if (outboxState.blockedByOwner) throw new Error(outboxState.notice || 'بيانات معلّقة لحساب آخر؛ لا يمكن بدء وردية جديدة قبل حلها.');
      const permission = await requestPermissions(background);
      if (!permission.foreground) throw new Error('لم يتم منح صلاحية الموقع. لا يمكن بدء التتبع بدونها.');
      // Asked for background tracking but the phone said no: stop here with a clear reason
      // instead of running foreground-only and dying the moment the screen locks.
      if (background && !permission.background) throw new Error(BACKGROUND_PERMISSION_MESSAGE);
      // Starting a shift is a claim about the phone's current location; do not reuse cached GPS.
      const fix = await captureOnce({ maxAgeMs: 0 });
      if (!fix) throw new Error(locationIssueMessage() || 'GPS مطلوب — فعّل الموقع وانتظر حتى تثبت الإشارة قبل بدء الوردية.');
      const deviceId = await getDeviceId();
      const deviceName = await getDeviceName();
      if (!isCurrent()) return;
      const res = await startShift('1.0', fix, deviceId, deviceName);
      if (!isCurrent()) return;
      try {
        requireOwnedShift(res.shift, user?.id);
        const tracking = await startTracking(res.shift.id, { background: background && permission.background, startedAt: res.shift.started_at, isCurrent, ownerId: user?.id });
        if (!isCurrent()) return;
        if (background && !tracking.backgroundRunning) throw new Error(BACKGROUND_START_FAILED);
        trackingShiftRef.current = res.shift.id;
        setTrackingActive(true);
        setBackgroundNotice('');
      } catch (e) {
        let stopError: unknown;
        await stopTracking(isCurrent).catch(error => { stopError = error; });
        if (!isCurrent()) return;
        trackingShiftRef.current = null;
        setTrackingActive(false);
        // The server may already have opened the shift. Refresh its state rather than
        // pretending it didn't, and let the engineer retry from the consent sheet.
        await refresh();
        // Keep a specific background-tracking failure visible instead of replacing it with
        // the generic one.
        if (stopError) throw stopError;
        if (e instanceof Error && (e.message === BACKGROUND_START_FAILED || e.message.includes('أوقف الموقع من إعدادات الهاتف'))) throw e;
        throw new Error('تم بدء الوردية، لكن تعذر تشغيل تتبع الموقع. تأكد من صلاحية الموقع ثم حاول مجددًا.');
      }
      await refresh();
      // The shift just proved this phone can reach the server, so this is the moment to take the
      // customer list with him into the field — the check-in sheet falls back to it when the bars die.
      void loadCustomers();
    } catch (e) { setError((e as Error).message); throw e; }
    finally { setBusy(false); }
  }, [loadCustomers, refresh, user?.id]);

  const finishShift = useCallback(async () => {
    const generation = getSessionGeneration();
    const isCurrent = () => mounted.current && currentUserId.current === user?.id && getSessionGeneration() === generation;
    // Ending the shift with a customer visit still open left the server to close it without a
    // result, and the visit's duration became "when the shift happened to stop". The engineer
    // records the result first — one button away in the visits tab.
    // The poll's copy is up to fifteen seconds old in both directions: it can show a visit that
    // is already closed (blocking the engineer for nothing) or miss one he has just opened, and
    // then the server closes it with no result. Ask the server every time, and refuse only on a
    // positive answer — a failed request must not trap him in the field.
    const local = user?.id ? await queuedVisitState(user.id) : { starts: [], finished: [] };
    const fresh = await myVisits().catch(() => null);
    if (local.starts.length || local.finished.length || fresh?.visits.some(visit => visit.status === 'open')) {
      const message = 'فيه زيارة مفتوحة. سجّل نتيجتها من تبويب «الزيارات» الأول، وبعدها أنهِ الوردية.';
      setError(message);
      throw new Error(message);
    }
    setBusy(true); setError('');
    try {
      if (!isCurrent()) return;
      // Stop the shift visible when the action was initiated, not whichever shift happens to be
      // current when a delayed request reaches the server.
      const shift = requireOwnedShift(summary?.shift ?? (await shiftState()).shift, user?.id);
      if (!isCurrent()) return;
      await stopShift(shift.id);
      if (!isCurrent()) return;
      try { await stopTracking(isCurrent); }
      catch (error) {
        if (isCurrent()) { trackingShiftRef.current = null; setTrackingActive(false); await refresh().catch(() => undefined); }
        throw error;
      }
      if (!isCurrent()) return;
      trackingShiftRef.current = null;
      setTrackingActive(false);
      setBackgroundNotice('');
      await flushOutbox(user?.id);
      await refresh();
    } catch (e) { setError((e as Error).message); throw e; }
    finally { setBusy(false); }
  }, [refresh, summary?.shift, user?.id]);

  /**
   * The visit is the one record the whole product exists for, and a farm with no bars used to
   * make it impossible to record: the sheet answered "لا يوجد اتصال" and the visit was gone.
   * With no signal it is now kept on the phone, with the time it happened, and sent by the same
   * outbox that carries the positions.
   */
  const checkIn = useCallback(async (input: VisitInput) => {
    const generation = getSessionGeneration();
    const isCurrent = () => mounted.current && currentUserId.current === user?.id && getSessionGeneration() === generation;
    setBusy(true); setError('');
    try {
      if (!user?.id) throw new Error('انتهت الجلسة؛ سجّل الدخول قبل تسجيل الزيارة.');
      const result = await sendVisitWithOutbox(input, user.id);
      if (!isCurrent()) return;
      if (result.status === 'queued') {
        // A failed read after a successful save must not send the user back to a fresh form.
        await refreshQueuedVisits().catch(() => undefined);
        if (!isCurrent()) return;
        setPending(value => value + 1);
        setOfflineNotice(result.reason === 'session'
          ? 'الزيارة محفوظة على الهاتف لكن الجلسة انتهت؛ سجّل بنفس الحساب لمزامنتها، ولا تكررها.'
          : result.reason === 'storage' || result.reason === 'confirmation'
            ? 'الزيارة محفوظة لكن تعذر التأكد من وصولها أو تحديث المزامنة؛ راجع المكتب ولا تكررها.'
            : 'الزيارة محفوظة على الهاتف ولم نتأكد من وصولها. ستتم محاولة مزامنتها أثناء فتح التطبيق؛ لا تكررها.');
        if (result.reason === 'session') onSessionExpired();
        return;
      }
      await refresh();
    } catch (e) { if (isCurrent()) setError((e as Error).message); throw e; }
    finally { if (isCurrent()) setBusy(false); }
  }, [refresh, user?.id, refreshQueuedVisits, onSessionExpired]);

  /**
   * An order is a quantities-only record: no GPS, no shift, no open-visit lock — the office priced
   * what the yard agreed, and the agreement does not care where the phone was standing. With no
   * signal the same outbox that carries visits holds it, keyed by the phone's own uuid, so the
   * office receives the order once even if the phone replays it five times.
   */
  const submitOrder = useCallback(async (input: OrderInput) => {
    setBusy(true); setError('');
    try {
      const result = await sendOrderWithOutbox(input, user?.id);
      if (result.status === 'queued') {
        setPending(value => value + 1);
        setOfflineNotice(result.reason === 'session'
          ? 'الطلبية محفوظة على الهاتف لكن الجلسة انتهت؛ سجّل بنفس الحساب لمزامنتها.'
          : result.reason === 'storage' || result.reason === 'confirmation'
            ? 'الطلبية محفوظة لكن تعذر التأكد من تأكيدها أو تحديث المزامنة؛ راجع المكتب ولا تكررها.'
            : 'الطلبية محفوظة على الهاتف؛ لم نتأكد من وصولها بعد، وسيُعاد إرسالها بنفس المعرّف.');
        if (result.reason === 'session') onSessionExpired();
        return 'queued' as const;
      }
      await refresh();
      return 'sent' as const;
    } catch (e) { setError((e as Error).message); throw e; }
    finally { setBusy(false); }
  }, [refresh, user?.id, onSessionExpired]);

  const checkOut = useCallback(async (id: string, input: CheckOutInput) => {
    const generation = getSessionGeneration();
    const isCurrent = () => mounted.current && currentUserId.current === user?.id && getSessionGeneration() === generation;
    setBusy(true); setError('');
    try {
      if (!user?.id) throw new Error('انتهت الجلسة؛ سجّل الدخول قبل إنهاء الزيارة.');
      const requestCapturedAt = Date.now();
      const result = await sendCheckoutWithOutbox(id, { ...input, requestId: randomUUID(), requestCapturedAt }, user.id);
      // A session swap mid-flight means this sheet no longer owns the answer: the row is saved
      // under the id, but the human must not be told «تم» for a phone that changed hands.
      if (!isCurrent()) return 'queued' as const;
      if (result.status === 'queued') {
        // Never reopen a fresh form just because a read after a successful save failed.
        await refreshQueuedVisits().catch(() => undefined);
        if (!isCurrent()) return 'queued' as const;
        setPending(value => value + 1);
        setOfflineNotice(result.reason === 'dependency'
          ? 'نتيجة الزيارة محفوظة على الهاتف وتنتظر مزامنة بداية الزيارة. لا تكررها.'
          : result.reason === 'session'
            ? 'نتيجة الزيارة محفوظة على الهاتف لكن الجلسة انتهت؛ سجّل بنفس الحساب لمزامنتها، ولا تكررها.'
            : result.reason === 'rejected'
              ? `نتيجة الزيارة محفوظة على الهاتف لكن الرد لم يقبلها: ${result.detail || 'راجع المكتب'}؛ لا تكررها وراجع المكتب.`
              : result.reason === 'storage' || result.reason === 'confirmation'
                ? 'نتيجة الزيارة محفوظة لكن تعذر التأكد من وصولها أو تحديث المزامنة؛ راجع المكتب ولا تكررها.'
                : 'نتيجة الزيارة محفوظة على الهاتف ولم نتأكد من وصولها. سيحاول التطبيق مزامنتها أثناء فتحه؛ لا تكررها.');
        if (result.reason === 'session') onSessionExpired();
        return 'queued' as const;
      }
      await refresh();
      return 'sent' as const;
    } catch (e) { if (isCurrent()) setError((e as Error).message); throw e; }
    finally { if (isCurrent()) setBusy(false); }
  }, [refresh, user?.id, refreshQueuedVisits, onSessionExpired]);

  return {
    summary, visits, queuedVisits, pending, loading, busy, trackingActive, syncNotice, gpsSaveNotice, acknowledgeGpsNotice, offlineNotice, restoredAgeNotice, backgroundNotice, error,
    customers, customersLoading, customersNotice, loadCustomers,
    products, productsLoading, productsNotice, loadProducts,
    clearError: () => setError(''),
    refresh, beginShift, resumeTracking, finishShift, checkIn, checkOut, submitOrder,
  };
}
