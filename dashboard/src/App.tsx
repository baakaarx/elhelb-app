import { useReveal } from './useReveal';
import DashboardIcon from './DashboardIcon';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { io, type Socket } from 'socket.io-client';
import { API_AUTH_REQUIRED_EVENT, API_SESSION_CHANGED_EVENT, ApiError, api, clearBoundSession, unbindSession, del, getToken, getSessionGeneration, patch, post } from './api';
import { dateTimeText, localDay, localDateText, timeText } from './dates';
import { ago, durationText, formatNumber, isManager, logout, me, passwordPolicy } from './session';
import Login from './Login';
import MapView from './MapView';
import LocationName from './LocationName';
import { batteryText, batteryWarning, latestBattery, movementStatus, shiftText } from './locationStatus';
import Reports from './Reports';
import Performance from './Performance';
import AgentPanel from './AgentPanel';
import Monthly from './Monthly';
import Customers from './Customers';
import Sales from './Sales';
import Collections from './Collections';
import Warehouses from './Warehouses';
import Staff from './Staff';
import SearchableList from './SearchableList';
import { orderChime } from './orderSound';
import type { IdleReport, ManagerAlert, Overview, Rep, RepImpact, RouteResponse, User, Visit } from './types';
import ConfirmAction from './ConfirmAction';
import { visitPurposeLabels } from './types';
import StockSettlements from './StockSettlements';
import CustomerReturn from './CustomerReturn';

type Tab = 'live' | 'performance' | 'monthly' | 'reports' | 'customers' | 'products' | 'team' | 'account' | 'agent' | 'warehouses' | 'stocktakes' | 'staff' | 'collections';
const tabs: { id: Tab; label: string }[] = [
  { id: 'live', label: 'مركز العمليات' },
  { id: 'monthly', label: 'السجل الشهري' },
  { id: 'performance', label: 'مؤشرات التأثير' },
  { id: 'reports', label: 'الزيارات والطلبيات' },
  { id: 'customers', label: 'العملاء' },
  { id: 'products', label: 'المبيعات' },
  { id: 'collections', label: 'تحصيل الميدان' },
  { id: 'warehouses', label: 'المخازن' },
  { id: 'stocktakes', label: 'الجرد والتسويات' },
  { id: 'staff', label: 'حسابات المكتب' },
  { id: 'team', label: 'فريق الميدان' },
  { id: 'agent', label: 'المساعد الذكي' },
  { id: 'account', label: 'هويتي' },
];

export default function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [alerts, setAlerts] = useState<ManagerAlert[]>([]);
  const [idleReports, setIdleReports] = useState<IdleReport[]>([]);
  const [tab, setTab] = useState<Tab>('live');
  const pageHeader = useReveal<HTMLElement>();
  const navigate = (next:Tab) => {if(next!=='products')setInvoiceOrderId(null);setTab(next);pageHeader.reveal();};
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectionJump, setSelectionJump] = useState(0);
  const [selectedIdleId, setSelectedIdleId] = useState<string | null>(null);
  const selectedSummaryRef = useRef<HTMLDivElement>(null);
  const [visits, setVisits] = useState<Visit[]>([]);
  // Bumped by a deletion on this screen so the list refetches now, not on the 30-second clock.
  const [visitsVersion, setVisitsVersion] = useState(0);
  const [route, setRoute] = useState<RouteResponse | null>(null);
  const [routeDate, setRouteDate] = useState('');
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  const [clock, setClock] = useState(Date.now());
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  /**
   * Bumped whenever a report may have changed, so the reports screen reloads itself.
   *
   * That screen used to load once when it opened: a manager sitting on it while an engineer
   * submitted a daily report saw nothing until he switched tabs and came back.
   */
  const [reportsVersion, setReportsVersion] = useState(0);
  /** Same idea for the orders queue: a send from the field must open the list, not wait for the tab to be re-entered. */
  const [ordersVersion, setOrdersVersion] = useState(0);
  const bumpOrders = useCallback(() => setOrdersVersion(value => value + 1), []);
  const bumpReports = useCallback(() => setReportsVersion(value => value + 1), []);
  const socketRef = useRef<Socket | null>(null);
  const liveRef = useRef(false);
  const orderNoticeCursor = useRef<number | null>(null);
  const audioRef = useRef<AudioContext | null>(null);
  const soundOnRef = useRef(false);
  const [soundOn, setSoundOn] = useState(false);
  const [soundError, setSoundError] = useState('');
  /** The one-shot gesture unlock, kept reachable so logout can drop it with the session. */
  const soundUnlockCleanup = useRef<(() => void) | null>(null);
  /** Browser push: offered only where a browser can actually deliver it (secure context + SW). */
  const [webPush, setWebPush] = useState({ supported: false, configured: false, subscribed: false, publicKey: '' });
  const [webPushError, setWebPushError] = useState('');
  const [orderNotice, setOrderNotice] = useState('');
  const [openOrdersRequest, setOpenOrdersRequest] = useState(0);
  const [invoiceOrderId, setInvoiceOrderId] = useState<string | null>(null);
  const orderNoticeOrderId = useRef<string | null>(null);
  const updateOrderNotice = useCallback((id: unknown, detail?: { id?: unknown; sold?: unknown; customerName?: unknown; repName?: unknown }, initial = false) => {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) return;
    const before = orderNoticeCursor.current;
    if (before === null) {
      orderNoticeCursor.current = id;
      if (initial || id === 0) return;
    } else {
      if (id <= before) return;
      orderNoticeCursor.current = id;
    }
    if (detail?.sold === true) return;
    orderNoticeOrderId.current = typeof detail?.id === 'string' ? detail.id : null;
    const customer = typeof detail?.customerName === 'string' ? detail.customerName : '';
    const rep = typeof detail?.repName === 'string' ? detail.repName : '';
    setOrderNotice(customer ? `وصلت طلبية جديدة: ${customer}${rep ? ` · المهندس ${rep}` : ''}` : 'وصلت طلبية جديدة أثناء تحديث الاتصال.');
    if (soundOnRef.current && audioRef.current) void orderChime(audioRef.current).catch(() => {
      soundOnRef.current = false; setSoundOn(false); setSoundError('الصوت اتوقف في المتصفح. اضغط تفعيل الصوت مرة أخرى.');
    });
  }, []);
  const enableOrderSound = useCallback(async () => {
    // The choice is stored per account: two managers on one device must not inherit each
    // other's setting, which is the same reason clearSession keeps resetting the in-memory flag.
    const save = (value: 'true' | 'false') => {
      if (!user) return;
      try { localStorage.setItem(`mandoub.orderSound.${user.id}`, value); } catch { /* private mode: the toggle still works for this session */ }
    };
    if (soundOnRef.current) {
      soundOnRef.current = false; setSoundOn(false); setSoundError(''); save('false'); return;
    }
    try {
      const Audio = window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Audio) throw new Error('unsupported');
      const context = audioRef.current ?? new Audio(); audioRef.current = context;
      await orderChime(context);
      soundOnRef.current = true; setSoundOn(true); setSoundError(''); save('true');
    } catch {
      // The browser refused right now — that is not the manager choosing «off», so the stored
      // choice stays untouched and the next load tries again.
      soundOnRef.current = false; setSoundOn(false); setSoundError('تعذر تشغيل الصوت. راجع صوت الجهاز وإعدادات المتصفح وحاول تاني.');
    }
  }, [user]);
  useEffect(() => () => { if (audioRef.current) void audioRef.current.close(); }, []);

  /**
   * Browser push is discovered, not assumed: the status endpoint answers only when the server
   * has a VAPID pair, and the button exists only where the browser can really deliver — a
   * plain-http tab has no service workers, so the button stays hidden instead of failing on click.
   */
  useEffect(() => {
    if (!user) { setWebPush({ supported: false, configured: false, subscribed: false, publicKey: '' }); return; }
    const supported = window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    if (!supported) { setWebPush({ supported: false, configured: false, subscribed: false, publicKey: '' }); return; }
    let alive = true;
    void api<{ configured: boolean; subscribed: boolean; publicKey?: string }>('/api/push/web/status')
      .then(value => {
        if (!alive) return;
        setWebPush({
          supported: true,
          configured: !!value.configured,
          subscribed: !!value.subscribed,
          publicKey: typeof value.publicKey === 'string' ? value.publicKey : '',
        });
      })
      .catch(() => {
        // A network/auth failure lands here and hides the button rather than offering a
        // control that cannot work; the real «not configured» answer arrives as `configured:false`.
        if (alive) setWebPush({ supported: true, configured: false, subscribed: false, publicKey: '' });
      });
    return () => { alive = false; };
  }, [user]);

  /** base64url → bytes: the VAPID public key arrives as a string, the browser wants bytes. */
  const vapidKeyBytes = (key: string) => {
    const base64 = key.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };

  /**
   * Subscribe / unsubscribe the browser. The server holds the row and is told first on the way
   * in (so a row without permission is impossible) and last on the way out (so an endpoint that
   * vanished locally is still cleaned up server-side). Every failure lands in a banner instead
   * of an unhandled rejection — the button must never fail silently.
   */
  const toggleWebPush = useCallback(async () => {
    if (!webPush.supported || !webPush.configured || !webPush.publicKey) return;
    setWebPushError('');
    try {
      if (webPush.subscribed) {
        const registration = await navigator.serviceWorker.ready;
        const existing = await registration.pushManager.getSubscription();
        const endpoint = existing?.endpoint;
        if (existing) await existing.unsubscribe();
        await api('/api/push/web/unsubscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint }),
        });
        setWebPush(value => ({ ...value, subscribed: false }));
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setWebPushError('المتصفح رفض إذن الإشعارات — راجع إعدادات الموقع في المتصفح وحاول تاني.');
        return;
      }
      const registration = await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: vapidKeyBytes(webPush.publicKey),
      });
      const keys = (subscription.toJSON() as { keys?: { p256dh?: string; auth?: string } }).keys || {};
      await api('/api/push/web/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: subscription.endpoint, p256dh: keys.p256dh, auth: keys.auth }),
      });
      setWebPush(value => ({ ...value, subscribed: true }));
    } catch {
      setWebPushError('تعذر تفعيل إشعارات المتصفح — جرّب تاني أو راجع إعدادات المتصفح.');
    }
  }, [webPush]);
  /**
   * The order sound defaults to ON, and the manager's choice lives in localStorage under his
   * own account key. The browser still refuses audio before the first gesture — a hard rule no
   * setting can override — so a suspended context gets exactly one quiet unlock attempt on the
   * first pointer or key press. A refusal never flips the stored choice: «the browser said no
   * now» is not «the manager turned it off».
   */
  useEffect(() => {
    if (!user) return;
    let stored: string | null = null;
    try { stored = localStorage.getItem(`mandoub.orderSound.${user.id}`); } catch { /* private mode */ }
    const on = stored !== 'false'; // first time on this account: on
    soundOnRef.current = on;
    setSoundOn(on);
    setSoundError('');
    if (!on) return; // stays off across reloads and gestures, by the manager's own choice
    const Audio = window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Audio) return;
    let context: AudioContext;
    try {
      context = audioRef.current ?? new Audio();
      audioRef.current = context;
    } catch {
      // The browser will not give us an audio pipeline at all: same existing message, and the
      // stored choice stays «on» so the next visit tries again.
      soundOnRef.current = false; setSoundOn(false);
      setSoundError('تعذر تشغيل الصوت. راجع صوت الجهاز وإعدادات المتصفح وحاول تاني.');
      return;
    }
    if (context.state === 'running') return;
    const unlock = () => {
      window.removeEventListener('pointerdown', unlock, true);
      window.removeEventListener('keydown', unlock, true);
      soundUnlockCleanup.current = null;
      void context.resume().catch(() => {
        // Refused even with a gesture behind it: the existing message invites the re-enable
        // that retries, and the stored choice is left alone either way.
        if (!soundOnRef.current) return;
        soundOnRef.current = false; setSoundOn(false);
        setSoundError('الصوت اتوقف في المتصفح. اضغط تفعيل الصوت مرة أخرى.');
      });
    };
    window.addEventListener('pointerdown', unlock, true);
    window.addEventListener('keydown', unlock, true);
    soundUnlockCleanup.current = () => {
      window.removeEventListener('pointerdown', unlock, true);
      window.removeEventListener('keydown', unlock, true);
    };
    return () => { soundUnlockCleanup.current?.(); soundUnlockCleanup.current = null; };
  }, [user]);
  const clearSession = useCallback((preserveToken = false) => {
    if (preserveToken) unbindSession(); else clearBoundSession();
    liveRef.current = false;
    setUser(null);
    setOverview(null);
    setAlerts([]);
    setIdleReports([]);
    setSelectedId(null);
    setSelectedIdleId(null);
    setSelectionJump(0);
    setVisits([]);
    setRoute(null);
    setRouteDate('');
    setConnected(false);
    setSyncedAt(null);
    setError('');
    orderNoticeCursor.current = null; orderNoticeOrderId.current = null; setOrderNotice(''); setOpenOrdersRequest(0); setInvoiceOrderId(null);
    soundOnRef.current = false; setSoundOn(false); setSoundError('');
    if (audioRef.current) { void audioRef.current.close(); audioRef.current = null; }
  }, []);

  useEffect(() => {
    const clearValidity = (event: Event) => {
      const field = event.target;
      if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement) field.setCustomValidity('');
    };
    const explainInvalid = (event: Event) => {
      const field = event.target;
      if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement)) return;
      const validity = field.validity;
      let message = 'راجع البيانات المكتوبة.';
      if (validity.valueMissing) message = field instanceof HTMLSelectElement ? 'اختار من القائمة.' : 'اكتب البيانات المطلوبة.';
      else if (validity.typeMismatch && field instanceof HTMLInputElement && field.type === 'email') message = 'اكتب بريدًا إلكترونيًا صحيحًا.';
      else if (validity.tooShort && !(field instanceof HTMLSelectElement)) message = `اكتب ${field.minLength} أحرف على الأقل.`;
      else if (validity.tooLong && !(field instanceof HTMLSelectElement)) message = `اكتب ${field.maxLength} حرفًا على الأكثر.`;
      else if (validity.rangeUnderflow || validity.rangeOverflow || validity.stepMismatch || validity.badInput) message = 'اكتب رقمًا صحيحًا في الحدود المسموحة.';
      field.setCustomValidity(message);
    };
    document.addEventListener('invalid', explainInvalid, true);
    document.addEventListener('input', clearValidity, true);
    document.addEventListener('change', clearValidity, true);
    return () => { document.removeEventListener('invalid', explainInvalid, true); document.removeEventListener('input', clearValidity, true); document.removeEventListener('change', clearValidity, true); };
  }, []);
  useEffect(() => {
    const expired = () => clearSession();
    const changed = () => clearSession(true);
    window.addEventListener(API_AUTH_REQUIRED_EVENT, expired);
    window.addEventListener(API_SESSION_CHANGED_EVENT, changed);
    return () => { window.removeEventListener(API_AUTH_REQUIRED_EVENT, expired); window.removeEventListener(API_SESSION_CHANGED_EVENT, changed); };
  }, [clearSession]);
  useEffect(() => {
    if (!user) return;
    const changed = (event: StorageEvent) => { if (event.key === 'mandoub.token' && event.oldValue !== event.newValue) clearSession(true); };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [user, clearSession]);
  useEffect(() => {
    let active = true; const generation = getSessionGeneration();
    void me().then(value => { if (active && generation === getSessionGeneration()) setUser(value); })
      .catch(() => { if (active && generation === getSessionGeneration()) setUser(null); });
    return () => { active = false; };
  }, []);
  useEffect(() => { const timer = setInterval(() => setClock(Date.now()), 5000); return () => clearInterval(timer); }, []);

  const refresh = useCallback(async () => {
    try {
      const [nextOverview, nextAlerts, nextIdle] = await Promise.all([
        api<Overview>('/api/overview'),
        api<{ alerts: ManagerAlert[] }>('/api/alerts'),
        // Stillness justifications: the engineer sends them from the phone, and without them
        // the manager only saw the alert vanish — never why.
        api<{ reports: IdleReport[] }>('/api/idle-reports?limit=20').catch(() => ({ reports: [] })),
      ]);
      updateOrderNotice(nextOverview.latestOrderNoticeId, {id:nextOverview.latestOrderNoticeOrderId,sold:nextOverview.latestOrderNoticeSold}, orderNoticeCursor.current === null);
      if ((nextOverview.sentOrders ?? 0) === 0 || (nextOverview.latestOrderNoticeSold && nextOverview.latestOrderNoticeOrderId === orderNoticeOrderId.current)) { orderNoticeOrderId.current = null; setOrderNotice(''); }
      setOverview(nextOverview);
      setAlerts(nextAlerts.alerts.filter(alert => alert.code !== 'missing_daily_report' && alert.code !== 'stale_reviews'));
      setIdleReports(nextIdle.reports);
      setSyncedAt(Date.now());
      setError('');
      // With no live socket the poll is the only thing that can notice a new report, so the
      // reports screen follows it; when the socket is up its events do that job instead.
      if (!liveRef.current) { bumpReports(); bumpOrders(); }
    } catch (e) {
      // api() removes an expired/invalid token on 401. Move back to login as well, rather than
      // leaving the manager-looking dashboard mounted with requests that can never succeed.
      if (e instanceof ApiError && (e.status === 401 || e.code === 'CLIENT_ROLE_MISMATCH')) {
        clearSession();
        return;
      }
      setError(e instanceof Error ? e.message : 'تعذر تحديث البيانات.');
    }
  }, [bumpReports, bumpOrders, clearSession, updateOrderNotice]);

  useEffect(() => {
    if (!user || user.role !== 'admin' || user.accessScope === 'warehouse') return;
    refresh();
    const socket = io('/', { auth: { token: getToken() }, transports: ['websocket', 'polling'], reconnectionDelayMax: 5000 });
    socketRef.current = socket;
    socket.on('connect', () => { liveRef.current = true; setConnected(true); bumpOrders(); });
    socket.on('disconnect', () => { liveRef.current = false; setConnected(false); });
    socket.on('connect_error', () => { liveRef.current = false; setConnected(false); });
    socket.on('overview', (data: Overview) => { updateOrderNotice(data.latestOrderNoticeId, {id:data.latestOrderNoticeOrderId,sold:data.latestOrderNoticeSold}, orderNoticeCursor.current === null); if ((data.sentOrders ?? 0) === 0 || (data.latestOrderNoticeSold && data.latestOrderNoticeOrderId === orderNoticeOrderId.current)) { orderNoticeOrderId.current = null; setOrderNotice(''); } setOverview(data); setSyncedAt(Date.now()); });
    // Each field event used to launch three HTTP requests immediately. A burst of visits and
    // orders could exhaust the dashboard user's rate limit even though the engineers had
    // separate budgets. Batch invalidations over a short, bounded window; don't debounce by
    // resetting the timer, or a continuous stream could prevent the screen from refreshing.
    let eventTimer: ReturnType<typeof setTimeout> | null = null;
    let reportsDirty = false;
    let ordersDirty = false;
    const scheduleEventRefresh = (kind: 'report' | 'order') => {
      if (kind === 'report') reportsDirty = true; else ordersDirty = true;
      if (eventTimer !== null) return;
      eventTimer = setTimeout(() => {
        eventTimer = null;
        if (reportsDirty) { reportsDirty = false; bumpReports(); }
        if (ordersDirty) { ordersDirty = false; bumpOrders(); }
        void refresh();
      }, 1000);
    };
    socket.on('report', () => scheduleEventRefresh('report'));
    socket.on('daily-report', () => scheduleEventRefresh('report'));
    socket.on('visit', () => scheduleEventRefresh('report'));
    socket.on('order', (event: { id?: string; sold?: boolean; noticeId?: number; customerName?: string; repName?: string }) => { if (event?.sold && event.id && orderNoticeOrderId.current === event.id) { orderNoticeOrderId.current = null; setOrderNotice(''); } updateOrderNotice(event?.noticeId, event); scheduleEventRefresh('order'); });
    return () => { if (eventTimer !== null) clearTimeout(eventTimer); liveRef.current = false; socket.close(); socketRef.current = null; };
    // `connected` is intentionally excluded: re-creating the socket on every connect event would
    // churn connections. The poll below has its own effect precisely so it can follow it.
  }, [user, refresh, bumpReports, bumpOrders, updateOrderNotice]);

  // The polling rate depends on the live socket, and the value read when the socket effect ran
  // was always the initial `false` — so a connected dashboard kept asking three endpoints every
  // two seconds instead of every thirty. Re-creating only the timer keeps the socket untouched.
  useEffect(() => {
    if (!user || user.role !== 'admin' || user.accessScope === 'warehouse') return;
    const poll = setInterval(refresh, connected ? 30000 : 2000);
    return () => clearInterval(poll);
  }, [user, refresh, connected]);

  const reps = overview?.reps ?? [];
  const selected = useMemo(() => reps.find(r => r.id === selectedId) ?? null, [reps, selectedId]);
  const trackingNow = reps.filter(r => r.tracking).length;
  const totalKm = reps.reduce((sum, r) => sum + r.distanceMeters, 0);
  const warnCount = alerts.filter(a => a.level === 'warn').length;
  // Server owns the threshold so the map text, alert list and fresh-signal count agree.
  const staleGpsMinutes = overview?.staleGpsMinutes ?? 10;
  const staleMs = staleGpsMinutes * 60000;
  // Compare GPS timestamps with the API clock, then advance it locally between refreshes; this
  // avoids a manager laptop's clock skew changing who appears to have a current signal.
  const serverNow = overview?.serverTime !== undefined && syncedAt !== null
    ? overview.serverTime + Math.max(0, clock - syncedAt)
    : clock;
  // A visit in progress widens the window for that engineer only (the server ships
  // `staleLimitMinutes`), so a manager counting "fresh signal" is counting the same people the
  // alert list leaves alone.
  const freshSignalCount = reps.filter(rep => {
    const recordedAt = rep.location?.recordedAt;
    const limitMs = rep.staleLimitMinutes ? rep.staleLimitMinutes * 60_000 : staleMs;
    return rep.tracking && typeof recordedAt === 'number'
      && recordedAt <= serverNow + 120_000
      && serverNow - recordedAt <= limitMs;
  }).length;
  const visitStaleMinutes = reps.reduce((max, rep) => Math.max(max, rep.staleLimitMinutes ?? 0), 0);
  const selectedIdle = useMemo(() => idleReports.find(r => r.id === selectedIdleId && r.userId === selectedId) ?? idleReports.find(r => r.userId === selectedId) ?? null, [idleReports, selectedId, selectedIdleId]);

  // Alerts live above the map and team list. Selecting alone can happen entirely off-screen,
  // especially on a phone; move focus and the viewport to the selected engineer every time.
  function openEngineer(repId:string, eventAt?:number, idleId?:string) {
    if (!reps.some(rep => rep.id === repId)) return false;
    setSelectedId(repId);
    setSelectedIdleId(idleId ?? null);
    setRouteDate(typeof eventAt === 'number' && Number.isFinite(eventAt) ? localDay(overview?.timezone,eventAt) : '');
    setSelectionJump(value => value + 1);
    return true;
  }
  useLayoutEffect(() => {
    if (!selectionJump || !selectedSummaryRef.current) return;
    const summary=selectedSummaryRef.current;
    summary.focus({preventScroll:true});
    summary.scrollIntoView({block:'start',behavior:'auto'});
  }, [selectionJump]);

  // The trail is refreshed on its own slow clock. Tying it to `overview.serverTime` meant every
  // live position update re-downloaded the selected engineer's whole day, several times a minute.
  useEffect(() => {
    if (!selectedId) { setRoute(null); setVisits([]); return; }
    let cancelled = false;
    // Do not leave the previous engineer/day visible while the new route is loading.
    setRoute(null);
    setVisits([]);
    // The panel is labelled "زيارات اليوم" when no date is picked, so it has to ask for that day:
    // without it the list showed every visit the engineer ever made under a "today" heading.
    const day = routeDate || localDay(overview?.timezone);
    const query = `?date=${day}`;
    const load = () => {
      api<RouteResponse>(`/api/reps/${selectedId}/route${query}`)
        .then(res => { if (!cancelled) setRoute(res); })
        .catch(() => { if (!cancelled) setRoute(null); });
      const fetchVisits = async () => {
        const url = `/api/visits${query}&repId=${selectedId}`;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const first = await api<{ visits: Visit[]; total?: number; revision?: string }>(url);
            const rows = [...first.visits];
            const total = first.total ?? rows.length;
            while (!cancelled && rows.length < total) {
              const revision = first.revision === undefined ? '' : `&revision=${encodeURIComponent(first.revision)}`;
              const next = await api<{ visits: Visit[] }>(`${url}&offset=${rows.length}${revision}`);
              if (!next.visits.length) throw new Error('تعذر تحميل الزيارات كاملة.');
              rows.push(...next.visits);
            }
            return rows;
          } catch (error) {
            if (!(error instanceof ApiError) || error.code !== 'VISITS_CHANGED' || attempt === 2) throw error;
          }
        }
        throw new Error('تعذر تحميل الزيارات كاملة.');
      };
      fetchVisits().then(rows => { if (!cancelled) setVisits(rows); })
        .catch(() => { if (!cancelled) setVisits([]); });
    };
    load();
    const timer = setInterval(load, 30000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [selectedId, routeDate, visitsVersion, overview?.timezone]);

  /*
   * A visit left open by a dead phone is the one field record that blocks the next one: the
   * engineer stands at the next door and gets «لديك زيارة مفتوحة». The manager can clear it here,
   * next to the map, instead of hunting for it in the reports page — which is where he is when it
   * happens.
   */
  async function removeVisit(id: string) {
    try {
      await del(`/api/visits/${id}`);
      setVisitsVersion(current => current + 1);
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : 'تعذر حذف الزيارة.'); }
  }

  if (user === undefined) return <div className="boot">جارٍ التحقق من الجلسة…</div>;
  if (!user) return <Login onLogin={setUser} />;
  if (!isManager(user)) return <EngineerOnlyNotice />;
  if (user.accessScope === 'warehouse') return <div className="app warehouse-app"><main className="content">
    <header className="topbar"><div><h1>المخازن</h1><p className="muted small">{user.name}</p></div>
      <button className="btn ghost sm" onClick={async () => { if (await logout()) clearSession(); }}>خروج</button></header>
    <Warehouses userId={user.id} />
  </main></div>;

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <img className="brand-img" src="/elhelb-mark.png" alt="الهلب جروب" width={44} height={44} />
          <div><strong>ELHELB GROUP</strong><small>شبكة الميدان · منذ 1993</small></div>
        </div>

        <p className="mobile-nav-hint">اسحب القائمة للتنقل بين الصفحات <span aria-hidden="true">←</span></p>
        <nav aria-label="التنقل الرئيسي">
          {tabs.map(item => (
            <div className="nav-entry" key={item.id}>
            {/* Section captions are pinned to tab ids, not positions: inserting a tab used to move
                «الفريق والإعدادات» above an unrelated item. */}
            {['live', 'reports', 'staff'].includes(item.id) && <span className="nav-section">{item.id === 'live' ? 'المتابعة' : item.id === 'reports' ? 'إدارة العمل' : 'الفريق والإعدادات'}</span>}
            <button className={tab === item.id ? 'nav-item active' : 'nav-item'} aria-current={tab === item.id ? 'page' : undefined} onClick={() => navigate(item.id)}>
              <DashboardIcon name={item.id} /><span className="nav-label">{item.label}</span>
              {item.id === 'reports' && overview && (overview.sentOrders ?? 0) > 0 && <em className="badge warn">{formatNumber(overview.sentOrders ?? 0)}</em>}
              {item.id === 'live' && warnCount > 0 && <em className="badge warn">{formatNumber(warnCount)}</em>}
            </button>
            </div>
          ))}
        </nav>
        <div className="sidebar-foot">
          <p className="small"><span className={connected ? 'status ok' : 'status'} /> {connected ? 'متصل بالبث الحي' : 'وضع التحديث الدوري'}</p>
          <p className="muted small">{overview ? `مدة الاحتفاظ: ${formatNumber(overview.retentionDays)} يوم` : 'جارٍ التحميل…'} · {overview?.timezone ?? 'Africa/Cairo'}</p>
        </div>
      </aside>
      <main className="content">
        <header className="topbar reveal-target" ref={pageHeader.ref} tabIndex={-1}>
          <div>
            <p className="topbar-eyebrow">الهلب جروب <span> / </span> لوحة الإدارة</p>
            <h1>{tabs.find(t => t.id === tab)?.label}</h1>
            <p className="muted small">{dateTimeText(clock, overview?.timezone)} · {user.name}</p>
          </div>
          <div className="topbar-actions">
            <button className="btn ghost sm" type="button" onClick={() => void enableOrderSound()}>{soundOn ? 'إيقاف صوت الطلبيات' : 'تفعيل صوت الطلبيات'}</button>
            {webPush.supported && webPush.configured && (
              <button className="btn ghost sm" type="button" onClick={() => void toggleWebPush()}>
                {webPush.subscribed ? 'إيقاف إشعارات المتصفح' : 'تفعيل إشعارات المتصفح'}
              </button>
            )}
            <button className="btn ghost sm refresh-button" onClick={() => refresh()}><DashboardIcon name="refresh" /> تحديث</button>
            <button className="btn ghost sm" onClick={async () => {
              if (await logout()) clearSession();
            }}>خروج</button>
          </div>
        </header>
        {error && <p className="error banner" role="alert">{error}</p>}
        {overview?.cleanupFailed === true && <p className="error banner" role="alert">تعذر إكمال تنظيف السجلات القديمة؛ قد تبقى بيانات بعد مدة الاحتفاظ. اطلب من فريق التشغيل مراجعة سجل السيرفر ومساحة القرص. ستُعاد المحاولة تلقائيًا.</p>}
        {soundError && <p className="error banner" role="alert">{soundError}</p>}
        {webPushError && <p className="error banner" role="alert">{webPushError}</p>}
        {orderNotice && <div className="order-notice" role="status"><strong>{orderNotice}</strong><div className="confirm-pair"><button className="btn primary sm" onClick={() => { setOpenOrdersRequest(v => v + 1); navigate('reports'); setOrderNotice(''); }}>عرض الطلبيات</button><button className="btn ghost sm" onClick={() => setOrderNotice('')}>إغلاق التنبيه</button></div></div>}
        {tab === 'live' && (
          <section className="page live-page">
            <div className="overview-heading"><div><span className="section-kicker">نظرة عامة</span><h2>متابعة العمل الميداني</h2><p className="muted">كل ما تحتاجه لمتابعة الفريق والطلبيات في مكان واحد.</p></div><span className="overview-status"><span className={connected ? 'status ok' : 'status'} />{connected ? 'متصل بالبث الحي' : 'وضع التحديث الدوري'}</span></div>
            {alerts.length > 0 && <AlertsPanel alerts={alerts} staleMinutes={overview?.staleGpsMinutes ?? 10} visitStaleMinutes={visitStaleMinutes} onPick={openEngineer} />}
            {idleReports.length > 0 && <JustificationsPanel reports={idleReports} clock={clock} onPick={openEngineer} />}
            <div className="stats">
              <Stat icon="signal" label="مهندسون بإشارة حديثة" value={formatNumber(freshSignalCount)} hint={`موقع خلال ${formatNumber(staleGpsMinutes)} دقيقة · من ${formatNumber(trackingNow)} يوم عمل مفتوح`} />
              <Stat icon="team" label="أيام عمل مفتوحة" value={formatNumber(trackingNow)} hint="المهندسون الذين بدأوا يوم عمل" />
              <Stat icon="distance" label="إجمالي مسافة اليوم" value={`${formatNumber(totalKm / 1000)} كم`} hint="تقديري بعد استبعاد النقاط الضعيفة" />
              <Stat icon="reports" label="طلبيات مستنية" value={formatNumber(overview?.sentOrders ?? 0)} hint="بانتظار تسجيل فاتورة" />
            </div>
            <div className="live-grid">
              <div className="panel map-panel">
                <div className="map-heading"><div><h3>خريطة الفريق</h3><p className="muted small">مواقع المهندسين ومساراتهم</p></div><span className="map-heading-icon"><DashboardIcon name="distance" /></span></div>
                <MapView reps={reps} selectedId={selectedId} route={route} live={connected} syncedAt={syncedAt} timezone={overview?.timezone} />
                <div className="map-controls">
                  <label className="field inline">
                    <span>يوم المسار</span>
                    <input type="date" lang="ar-EG" value={routeDate} max={localDay(overview?.timezone)} onChange={e => setRouteDate(e.target.value)} />
                  </label>
                  {routeDate && <button className="btn ghost sm" onClick={() => setRouteDate('')}>اليوم</button>}
                  {route && <span className="muted small">{arabicDate(route.date)} · {formatNumber(route.distanceMeters / 1000)} كم · {formatNumber(route.pointCount ?? route.points.length)} نقطة</span>}
                </div>
              </div>
              <div className="panel">
                <div className="team-panel-heading"><div><h3>الفريق الآن</h3><p className="muted small">اختر مهندسًا لعرض التفاصيل</p></div><span className="team-count">{formatNumber(reps.length)}</span></div>
                <SearchableList label="الفريق الآن" items={reps} text={r=>[r.name,r.region,r.email,r.phone,r.id]}>{rows=><ul className="rep-list">
                  {reps.length === 0 && <li className="empty">لا يوجد مهندسون بعد. أضفهم من صفحة الفريق.</li>}
                  {rows.map(rep => (
                    <li key={rep.id}>
                      <button className={selectedId === rep.id ? 'rep active' : 'rep'} onClick={() => {setSelectedIdleId(null);setSelectedId(rep.id);}}>
                        <span className="dot" style={{ background: rep.color }} aria-hidden="true" />
                        <span className="grow">
                          <strong>{rep.name}</strong>
                          <small>{movementStatus(rep, clock, staleMs, overview?.timezone)} · آخر موقع {ago(rep.location?.recordedAt ?? null, clock)} · {formatNumber(rep.visitsToday)} زيارة</small>
                        </span>
                        {/* The warning that matters: every fix carries the phone's battery, so a
                            device about to go silent is visible before the trail stops. Both bounds
                            (which reading counts, how old it may be) live in `batteryWarning`. */}
                        {(() => {
                          const percent = batteryWarning(rep, clock);
                          if (percent === null) return null;
                          return <span className="pill warn" title={`آخر قراءة من ${ago(latestBattery(rep)?.recordedAt ?? null, clock)}`}>بطارية {formatNumber(percent)}٪</span>;
                        })()}
                        {/* Work the phone is holding that never reached the office. Shown only when
                            the phone reports it at all: a build that does not is «unknown», and an
                            unknown is not an all-clear. A rejection is the louder of the two, because
                            it will not retry on its own. */}
                        {rep.outbox && rep.outbox.rejected > 0 && (
                          <span className="pill warn" title={`${formatNumber(rep.outbox.rejected)} عنصر رفضه السيرفر ومحتاج مراجعة على الهاتف`}>
                            مرفوض على الهاتف {formatNumber(rep.outbox.rejected)}
                          </span>
                        )}
                        {rep.outbox && rep.outbox.rejected === 0 && rep.outbox.pending > 0 && (
                          <span className="pill" title={`${formatNumber(rep.outbox.pending)} عنصر في انتظار المزامنة`}>
                            معلّق {formatNumber(rep.outbox.pending)}
                          </span>
                        )}
                        <span className={rep.online ? 'status ok' : 'status'} title={rep.online ? 'متصل' : 'غير متصل'} />
                        <small className="mono">{formatNumber(rep.distanceMeters / 1000)} كم</small>
                      </button>
                    </li>
                  ))}
                </ul>}</SearchableList>
                {selected && (
                  <div className="selected-summary" ref={selectedSummaryRef} role="region" aria-label="تفاصيل المهندس المحدد" tabIndex={-1}>
                    <h4>{selected.name}</h4>
                    <p className="muted small">{selected.phone || 'بدون هاتف'} · {movementStatus(selected, clock, staleMs, overview?.timezone)}</p>
                    <LocationName key={selected.id} location={selected.location} timezone={overview?.timezone} />
                    {selectedIdle && <p className="muted small">{selectedIdle.id === selectedIdleId ? 'تبرير الوقوف المختار' : 'آخر تبرير وقوف'}: {selectedIdle.reason} · {ago(selectedIdle.createdAt, clock)}</p>}
                    <dl>
                      <div><dt>آخر موقع</dt><dd>{ago(selected.location?.recordedAt ?? null, clock)}</dd></div>
                      <div><dt>دقة الموقع</dt><dd>{selected.location?.accuracy ? `${formatNumber(selected.location.accuracy)} م` : '—'}</dd></div>
                      <div><dt>البطارية</dt><dd>{batteryText(selected, clock)}</dd></div>
                      {/* «—» and «٠» are different answers: the first means this phone never said,
                          the second means it said it has nothing waiting. */}
                      <div><dt>بيانات على الهاتف</dt><dd>{selected.outbox
                        ? `${formatNumber(selected.outbox.rejected)} مرفوض · ${formatNumber(selected.outbox.pending)} معلّق · آخر تقرير ${ago(selected.outbox.reportedAt, clock)}`
                        : '— (الهاتف ما بلّغش)'}</dd></div>
                      {/* Measured from the trail, not from the phone's speed sensor: this is what
                          "كان واقف من الصبح" means when someone has to answer for it. */}
                      <div><dt>وقوف متواصل</dt><dd>{(selected.stationaryMinutes ?? 0) >= 5 ? `${formatNumber(selected.stationaryMinutes!)} دقيقة في نفس المنطقة` : '—'}</dd></div>
                      <div><dt>بداية يوم عمل</dt><dd>{shiftText(selected, overview?.timezone, clock)}</dd></div>
                      <div><dt>زيارات اليوم</dt><dd>{formatNumber(selected.visitsToday)}</dd></div>
                      <div><dt>زيارة مفتوحة</dt><dd>{selected.openVisit ? selected.openVisit.customerName : 'لا'}</dd></div>
                    </dl>
                    {visits.length > 0 && (
                      <div className="selected-visits">
                        <h5>زيارات {routeDate || 'اليوم'} ({formatNumber(visits.length)})</h5>
                        <SearchableList label="زيارات المهندس" items={visits} scope="البحث في الزيارات المحمّلة لهذا اليوم أو التاريخ." text={v=>[v.customerName,v.phone,v.governorate,v.district,v.village,v.outcome,v.notes,v.id]}>{rows=><div className="visit-cards">
                          {rows.map(visit => (
                            <article key={visit.id} className="card report visit-card">
                              <div className="report-head">
                                <span className="dot" style={{ background: visit.status === 'open' ? '#b45309' : '#2f7a5f' }} aria-hidden="true" />
                                <div className="grow">
                                  <h3>{visit.customerName}</h3>
                                  <p className="muted small">
                                    {visitPurposeLabels[visit.purpose]} · دخول {timeText(visit.checkedInAt, overview?.timezone)}
                                    {visit.checkedOutAt ? ` · خروج ${timeText(visit.checkedOutAt, overview?.timezone)}` : ''}
                                    {visit.status === 'open' ? ' · مفتوحة' : visit.durationSeconds === null ? (visit.autoClosed ? ' · أُغلقت تلقائيًا' : ' · منتهية') : ` · ${durationText(visit.durationSeconds)}`}
                                  </p>
                                </div>
                                <span className={visit.status === 'open' ? 'pill warn' : 'pill ok'}>{visit.status === 'open' ? 'مفتوحة' : 'منتهية'}</span>
                              </div>
                              {(visit.governorate || visit.district || visit.village || visit.phone) && (
                                <p className="muted small">
                                  {[visit.governorate, visit.district, visit.village].filter(Boolean).join(' · ') || '—'}
                                  {visit.phone ? ` · ${visit.phone}` : ''}
                                </p>
                              )}
                              {visit.outcome && <p className="body-text"><strong>النتيجة:</strong> {visit.outcome}</p>}
                              {visit.notes && <p className="body-text"><strong>ملاحظات:</strong> {visit.notes}</p>}
                              {/* The two marks a manager has to be able to see without exporting:
                                  a visit typed with no signal, and one that ended without a result. */}
                              {(visit.recordedOffline || visit.pendingResult) && (
                                <p className="visit-marks">
                                  {visit.recordedOffline ? 'من غير شبكة' : ''}
                                  {visit.recordedOffline && visit.pendingResult ? ' · ' : ''}
                                  {visit.pendingResult ? 'بدون نتيجة' : ''}
                                </p>
                              )}
                              <div className="report-actions">
                                <ConfirmAction label="حذف الزيارة" confirmLabel="تأكيد حذف الزيارة"
                                  detail={visit.status === 'open'
                                    ? 'مفتوحة — حذفها يحرّر المهندس يسجّل الزيارة الجاية.'
                                    : 'هيُحذف التسجيل من السجل الشهري.'}
                                  onConfirm={() => removeVisit(visit.id)} />
                              </div>
                            </article>
                          ))}
                        </div>}</SearchableList>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </section>
        )}
        {tab === 'performance' && <Performance reps={reps} staleGpsMinutes={overview?.staleGpsMinutes ?? 10} timezone={overview?.timezone} />}
        {tab === 'monthly' && <Monthly reps={reps} timezone={overview?.timezone} />}
        {tab === 'reports' && <Reports reps={reps} onReviewed={refresh} onInvoice={id=>{setInvoiceOrderId(id);navigate('products');}} version={reportsVersion} ordersVersion={ordersVersion} openOrdersRequest={openOrdersRequest} sentOrders={overview?.sentOrders ?? 0} timezone={overview?.timezone} />}
        {tab === 'customers' && <Customers timezone={overview?.timezone} />}
        {tab === 'products' && (typeof globalThis.crypto?.randomUUID === 'function' ? <Sales timezone={overview?.timezone} userId={user.id} ordersVersion={ordersVersion} requestedOrderId={invoiceOrderId} onOrderRequestHandled={()=>setInvoiceOrderId(null)} /> : <section className="page"><h2>المبيعات</h2><p className="error" role="alert">المتصفح لا يوفر حماية معرّفات العمليات على هذا الرابط. افتح اللوحة على نفس جهاز السيرفر عبر localhost، أو استخدم رابط HTTPS آمنًا ومتصفحًا حديثًا.</p></section>)}
        {tab === 'warehouses' && <Warehouses userId={user.id} />}
        {tab === 'stocktakes' && <>
          <CustomerReturn timezone={overview?.timezone} />
          <StockSettlements timezone={overview?.timezone} />
        </>}
        {tab === 'collections' && <Collections timezone={overview?.timezone} />}
        {tab === 'staff' && <Staff />}
  {tab === 'team' && <Team reps={reps} onChange={refresh} timezone={overview?.timezone} onAddWarehouseStaff={()=>navigate('staff')} minimumPasswordLength={passwordPolicy?.repMinimumLength ?? null} />}
        {tab === 'agent' && <AgentPanel alerts={alerts} onNavigate={navigate} timezone={overview?.timezone} />}
        {tab === 'account' && <Account user={user} overview={overview} onDeleted={clearSession} />}
      </main>
    </div>
  );
}

/**
 * A defensive fallback for an old or mis-scoped browser session. Engineer accounts belong in
 * the engineer client at /app; this manager dashboard never transfers the session there.
 */
function EngineerOnlyNotice() {
  useEffect(() => { clearBoundSession(); }, []);
  return (
    <div className="boot redirect" role="alert">
      <div>
        <strong>حساب المهندس لا يدخل لوحة الإدارة.</strong>
        <p>استخدم APK على Android أو موقع المهندس على iPhone لمتابعة عملك.</p>
        <p className="small"><a href="/">الرجوع إلى دخول الإدارة</a></p>
      </div>
    </div>
  );
}

function AlertsPanel({ alerts, staleMinutes, visitStaleMinutes = 0, onPick }: { alerts: ManagerAlert[]; staleMinutes: number; visitStaleMinutes?: number; onPick: (repId:string, eventAt?:number) => boolean }) {
  const [open, setOpen] = useState(true);
  const [pickError, setPickError] = useState('');
  const warn = alerts.filter(a => a.level === 'warn');
  const shown = open ? alerts : alerts.slice(0, 2);
  return (
    <div className="alerts-panel" role="region" aria-label="تنبيهات الميدان">
      <div className="alerts-head">
        <strong>تنبيهات الميدان <span className="pill warn">{formatNumber(warn.length)} مهم</span> <span className="pill">{formatNumber(alerts.length)} إجمالًا</span> <small className="muted">حد انقطاع الإشارة {formatNumber(staleMinutes)} دقيقة{visitStaleMinutes > staleMinutes ? ` · ${formatNumber(visitStaleMinutes)} دقيقة داخل زيارة مفتوحة` : ''}</small></strong>
        <button className="btn ghost sm" onClick={() => setOpen(value => !value)}>{open ? 'طي' : 'عرض الكل'}</button>
      </div>
      {pickError && <p className="error" role="alert">{pickError}</p>}
      <ul>
        {shown.map(alert => (
          <li key={alert.id} className={alert.level === 'warn' ? 'alert warn' : 'alert'}>
            <span className="alert-dot" aria-hidden="true" />
            <div className="grow">
              <strong>{alert.title}{alert.repName ? ` · ${alert.repName}` : ''}</strong>
              <small>{alert.detail}</small>
            </div>
            {alert.repId && <button className="btn ghost sm" onClick={() => {const visitAlert=alert.code==='long_open_visit'||alert.code==='open_visit_without_shift';setPickError(onPick(alert.repId!,visitAlert ? alert.at : undefined) ? '' : 'المهندس غير ظاهر في القائمة الحالية. حدّث البيانات وحاول تاني.');}}>فتح</button>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function JustificationsPanel({ reports, clock, onPick }: { reports: IdleReport[]; clock: number; onPick: (repId: string, eventAt?:number, idleId?:string) => boolean }) {
  const [open, setOpen] = useState(false);
  const [pickError, setPickError] = useState('');
  const shown = open ? reports : reports.slice(0, 3);
  return (
    <div className="alerts-panel" role="region" aria-label="تبريرات الوقوف">
      <div className="alerts-head">
        <strong>تبريرات الوقوف <span className="pill">{formatNumber(reports.length)}</span> <small className="muted">سبب السكون المرسل من الموبايل</small></strong>
        {reports.length > 3 && <button className="btn ghost sm" onClick={() => setOpen(value => !value)}>{open ? 'طي' : 'عرض الكل'}</button>}
      </div>
      {pickError && <p className="error" role="alert">{pickError}</p>}
      <ul>
        {shown.map(item => (
          <li key={item.id} className="alert">
            <span className="alert-dot" aria-hidden="true" />
            <div className="grow">
              <strong>{item.repName}{item.durationMinutes ? ` · توقف ${formatNumber(item.durationMinutes)} دقيقة` : ''}</strong>
              <small>{item.reason} · {ago(item.createdAt, clock)}</small>
            </div>
            <button className="btn ghost sm" onClick={() => setPickError(onPick(item.userId,item.createdAt,item.id) ? '' : 'المهندس غير ظاهر في القائمة الحالية. حدّث البيانات وحاول تاني.')}>فتح</button>
          </li>
        ))}
      </ul>
    </div>
  );
}

const arabicDate = (iso: string) => {
  const date = new Date(`${iso}T00:00:00`);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('ar-EG', { day: 'numeric', month: 'long', year: 'numeric' });
};

function Stat({ label, value, hint, icon }: { label: string; value: string; hint: string; icon: string }) {
  return <div className="stat"><div className="stat-heading"><span className="label">{label}</span><span className="stat-icon"><DashboardIcon name={icon} /></span></div><strong>{value}</strong><small>{hint}</small></div>;
}

/** The warning inside the confirm step: real counts, or the honest «مفيش سجلات». */
function impactText(impact: RepImpact): string {
  const rows = [
    impact.visits ? `${formatNumber(impact.visits)} زيارة` : '',
    impact.reports ? `${formatNumber(impact.reports)} تقرير ميدان` : '',
    impact.dailyReports ? `${formatNumber(impact.dailyReports)} تقرير يومي` : '',
    impact.locations ? `${formatNumber(impact.locations)} نقطة موقع` : '',
    impact.shifts ? `${formatNumber(impact.shifts)} يوم عمل` : '',
  ].filter(Boolean);
  // A collection receipt is money in the monthly register. It used to be counted as «تقرير»
  // and erased with the account; the server now refuses the deletion, and this line says why
  // before the manager clicks rather than after.
  const money = impact.collectionReceipts
    ? ` فيه ${formatNumber(impact.collectionReceipts)} إيصال تحصيل بقيمة ${formatNumber(impact.collectionAmount)} ج.م — ده فلوس في السجل المالي، والحذف هيتوقف عندها.`
    : '';
  return `هيُحذف نهائيًا: ${rows.length ? rows.join(' · ') : 'مفيش سجلات ميدانية'}.${impact.trackingNow ? ' فيه يوم عمل مفتوح هيتقفل.' : ''} الطلبيات ${formatNumber(impact.orders)} هتفضل محفوظة باسم المهندس${impact.pendingOrders ? `، منها ${formatNumber(impact.pendingOrders)} مستنية فاتورة` : ''}.${money}`;
}

function Team({ reps, onChange, timezone, onAddWarehouseStaff, minimumPasswordLength }: { reps: Rep[]; onChange: () => void | Promise<void>; timezone?: string; onAddWarehouseStaff: () => void; minimumPasswordLength: number | null }) {
  const [error, setError] = useState('');
  const [newRep, setNewRep] = useState({ name: '', email: '', password: '', phone: '', region: '' });
  const [createdReps, setCreatedReps] = useState<Rep[]>([]);
  const [creatingRep, setCreatingRep] = useState(false);
  const [createdRepMessage, setCreatedRepMessage] = useState('');
  const teamReps = useMemo(() => {
    const existingIds = new Set(reps.map(rep => rep.id));
    return [...reps, ...createdReps.filter(rep => !existingIds.has(rep.id))];
  }, [reps, createdReps]);
  async function createRep(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setCreatedRepMessage('');
    if (!newRep.region.trim()) { setError('اكتب منطقة المهندس.'); return; }
    setCreatingRep(true);
    try {
      const result = await post<{ user: User }>('/api/reps', {
        name: newRep.name.trim(), email: newRep.email.trim(), password: newRep.password,
        phone: newRep.phone.trim(), region: newRep.region.trim(),
      });
      setCreatedReps(current => [{
        ...result.user, online: false, createdAt: Date.now(), tracking: false, shiftStartedAt: null,
        lastSeen: null, location: null, distanceMeters: 0, pointCount: 0, visitsToday: 0, openVisit: null,
      }, ...current.filter(rep => rep.id !== result.user.id)]);
      setNewRep({ name: '', email: '', password: '', phone: '', region: '' });
      await onChange();
      setCreatedRepMessage(`تم إنشاء حساب ${result.user.name} (${result.user.email}). أرسل له كلمة المرور التي اخترتها بأمان.`);
    } catch (e) { setError(e instanceof Error ? e.message : 'تعذر إنشاء حساب المهندس.'); }
    finally { setCreatingRep(false); }
  }
  const regionForm = useReveal<HTMLFormElement>();
  const passwordPanel = useReveal<HTMLDivElement>();
  const teamNotice = useReveal<HTMLParagraphElement>();
  const [actionMessage,setActionMessage] = useState('');
  const [regionFor, setRegionFor] = useState<Rep | null>(null);
  const [regionValue, setRegionValue] = useState('');
  const [savingRegion, setSavingRegion] = useState(false);
  const [regionError, setRegionError] = useState('');
  async function saveRegion(event: FormEvent) {
    event.preventDefault();
    if (!regionFor || !regionValue.trim()) { setRegionError('اكتب منطقة المهندس.'); return; }
    setRegionError('');setSavingRegion(true);
    try {
      await patch(`/api/reps/${regionFor.id}`, { region: regionValue.trim() });
      setCreatedReps(current => current.map(rep => rep.id === regionFor.id ? { ...rep, region: regionValue.trim() } : rep));
      setActionMessage(`تم تحديث منطقة ${regionFor.name}.`);teamNotice.reveal();
      setRegionFor(null); setError(''); await onChange();
    } catch (e) { setRegionError(e instanceof Error ? e.message : 'تعذر حفظ المنطقة.'); }
    finally { setSavingRegion(false); }
  }
  const regionButton = (rep: Rep) => <button className="btn ghost sm" onClick={() => { setRegionFor(rep); setRegionValue(rep.region || ''); setActionMessage(''); setRegionError(''); setError(''); regionForm.reveal(); }}>تعديل المنطقة</button>;
  // A representative who forgets their password cannot sign in and cannot be emailed: the
  // manager has to hand out a new one. Kept inline instead of a browser prompt so the field is
  // masked and the rule (ten characters) is visible while typing.
  const [passwordFor, setPasswordFor] = useState<{ id: string; name: string } | null>(null);
  const [passwordValue, setPasswordValue] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  async function savePassword() {
    if (!passwordFor) return;
    const need = minimumPasswordLength;
    if (need !== null && passwordValue.trim().length < need) { setPasswordError(`كلمة المرور الجديدة قصيرة — ${formatNumber(need)} أحرف على الأقل.`); return; }
    setPasswordError('');setSavingPassword(true);
    try {
      await post(`/api/reps/${passwordFor.id}/password`, { password: passwordValue.trim() });
      setError('');
      setActionMessage(`تم تغيير كلمة مرور ${passwordFor.name}.`);teamNotice.reveal();
      setPasswordFor(null);
      setPasswordValue('');
      onChange();
    } catch (e) { setPasswordError(e instanceof Error ? e.message : 'تعذر تغيير كلمة المرور.'); }
    finally { setSavingPassword(false); }
  }
  /*
   * Deleting an engineer account is the one destructive thing this page can do, so it states what
   * goes with it. The counts come from the server on the first press (`GET /api/reps/:id/impact`)
   * rather than being guessed from the rows this page happens to hold — «امسح الحساب» and «امسح
   * سجله كله» are different requests, and only one of them is on offer here.
   */
  const [impacts, setImpacts] = useState<Record<string, { detail: string; ready: boolean }>>({});
  const impactRequests = useRef<Record<string, number>>({});
  async function loadImpact(rep: Rep) {
    const request = (impactRequests.current[rep.id] ?? 0) + 1;
    impactRequests.current[rep.id] = request;
    setImpacts(current => ({ ...current, [rep.id]: { detail: 'جارٍ حساب سجلات الحساب…', ready: false } }));
    try {
      const impact = await api<RepImpact>(`/api/reps/${rep.id}/impact`);
      if (impactRequests.current[rep.id] === request) setImpacts(current => ({ ...current, [rep.id]: { detail: impactText(impact), ready: true } }));
    } catch {
      if (impactRequests.current[rep.id] === request) setImpacts(current => ({ ...current, [rep.id]: { detail: 'تعذر حساب السجلات — ألغِ وجرب تاني.', ready: false } }));
    }
  }
  async function removeRep(rep: Rep) {
    try {
      await del(`/api/reps/${rep.id}`, { confirm: true });
      setError('');
      setCreatedReps(current => current.filter(row => row.id !== rep.id));
      await onChange();
      setCreatedRepMessage(`تم حذف حساب ${rep.name} وسجلاته الميدانية؛ الطلبيات باقية.`);
    } catch (e) { setError(e instanceof Error ? e.message : 'تعذر حذف الحساب.'); }
  }
  const deleteButton = (rep: Rep) => (
    <ConfirmAction label="حذف الحساب" confirmLabel="تأكيد الحذف النهائي" busyLabel="جارٍ الحذف…"
      detail={impacts[rep.id]?.detail || 'جارٍ حساب سجلات الحساب…'} confirmDisabled={!impacts[rep.id]?.ready} onArm={() => void loadImpact(rep)}
      onConfirm={() => removeRep(rep)} />
  );
  const passwordButton = (rep: Rep) => (
    <button className="btn ghost sm" onClick={() => { setError(''); setActionMessage(''); setPasswordError(''); setPasswordValue(''); setPasswordFor({ id: rep.id, name: rep.name }); passwordPanel.reveal(); }}>كلمة المرور</button>
  );
  const deviceButton = (rep: Rep) => (rep as any).deviceId ? (
    <button className="btn ghost sm" onClick={() => void resetDevice(rep)}>فك ربط الجهاز</button>
  ) : null;
  async function toggle(rep: Rep) {
    try { await patch(`/api/reps/${rep.id}`, { active: !rep.active }); onChange(); }
    catch (e) { setError(e instanceof Error ? e.message : 'تعذر تحديث الحساب.'); }
  }
  async function approve(rep: Rep, status: 'approved' | 'rejected') {
    try { await patch(`/api/reps/${rep.id}/approval`, { status }); onChange(); }
    catch (e) { setError(e instanceof Error ? e.message : 'تعذر تحديث الموافقة.'); }
  }
  async function resetDevice(rep: Rep) {
    try { await post(`/api/reps/${rep.id}/reset-device`, {}); onChange(); }
    catch (e) { setError(e instanceof Error ? e.message : 'تعذر إعادة ربط الجهاز.'); }
  }
  const pending = teamReps.filter(r => (r as any).approvalStatus === 'pending');
  const inWork = teamReps.filter(r => r.tracking || r.online);
  return (
    <section className="page">
      <header className="page-head"><div><h2>الفريق</h2><p className="muted">إدارة الفريق — من في الميدان حالاً وطابور القبول للمنضمين الجدد.</p></div></header>
      {error && <p className="error banner" role="alert">{error}</p>}
      <div className="panel">
        <h3 className="panel-title">إنشاء حساب مهندس</h3>
        <p className="muted small">أنشئ الحساب من هنا، ثم أرسل للمهندس بريده وكلمة المرور التي اخترتها عبر قناة آمنة. كلمة المرور {minimumPasswordLength === null ? 'بشرط السيرفر' : `${formatNumber(minimumPasswordLength)} أحرف على الأقل`}.</p>
        <button type="button" className="btn ghost sm" onClick={onAddWarehouseStaff}>إضافة حساب مسؤول مخازن</button>
        <form className="stack" onSubmit={event => void createRep(event)}>
          <div className="two-col">
            <label className="field">
              <span>اسم المهندس</span>
              <input required minLength={2} maxLength={80} autoComplete="name" value={newRep.name}
                onChange={event => setNewRep(current => ({ ...current, name: event.target.value }))} />
            </label>
            <label className="field">
              <span>البريد الإلكتروني</span>
              <input type="email" dir="ltr" required maxLength={254} autoComplete="email" value={newRep.email}
                onChange={event => setNewRep(current => ({ ...current, email: event.target.value }))} />
            </label>
            <label className="field">
              <span>كلمة المرور الأولية</span>
              <input type="password" dir="ltr" required minLength={minimumPasswordLength ?? undefined} maxLength={200} autoComplete="new-password"
                value={newRep.password} onChange={event => setNewRep(current => ({ ...current, password: event.target.value }))} />
            </label>
            <label className="field">
              <span>الهاتف <span className="muted">(اختياري)</span></span>
              <input type="tel" dir="ltr" maxLength={30} autoComplete="tel" value={newRep.phone}
                onChange={event => setNewRep(current => ({ ...current, phone: event.target.value }))} />
            </label>
            <label className="field">
              <span>المنطقة</span>
              <input required maxLength={80} autoComplete="address-level1" value={newRep.region}
                onChange={event => setNewRep(current => ({ ...current, region: event.target.value }))} />
            </label>
          </div>
          <div className="filters">
            <button className="btn primary" type="submit" disabled={creatingRep}>
              {creatingRep ? 'جارٍ إنشاء الحساب…' : 'إنشاء حساب المهندس'}
            </button>
          </div>
        </form>
        {createdRepMessage && <p className="ok-text" role="status">{createdRepMessage}</p>}
      </div>
      <div className="two-col">
        <div className="panel">
          <h3 className="panel-title">قبول المهندسين <span className="pill warn">{formatNumber(pending.length)} بانتظار الموافقة</span></h3>
          <p className="muted small">الحساب الذي تنشئه من النموذج أعلاه يصبح جاهزًا للدخول مباشرة. طلبات الانضمام المعلّقة (إن وُجدت) لا يمكنها الدخول حتى توافق عليها هنا.</p>
          <SearchableList label="طلبات قبول المهندسين" items={pending} text={r=>[r.name,r.email,r.region,r.id]}>{rows=><ul className="rep-list">
            {pending.length === 0 && <li className="empty">لا يوجد طلبات جديدة — كل المهندسين مقبولين.</li>}
            {rows.map(rep => (
              <li key={rep.id} className="team-row" style={{ borderColor: '#f0c27a', background: '#fffaf0' }}>
                <span className="dot" style={{ background: rep.color }} aria-hidden="true" />
                <span className="grow"><strong>{rep.name}</strong><small dir="ltr">{rep.email}</small><small>{(rep as any).oauthProvider ? `دخول عبر ${(rep as any).oauthProvider}` : rep.region || 'بدون منطقة'} · {rep.createdAt ? `انضم ${localDateText(rep.createdAt, timezone)}` : 'تاريخ الانضمام غير مسجّل'}</small>{(rep as any).deviceId ? <small className="mono" dir="ltr">📱 {(rep as any).deviceId.slice(0, 12)}…</small> : <small className="muted small">بدون جهاز بعد</small>}</span>
                <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {regionButton(rep)}
                  {deviceButton(rep)}
                  <button className="btn primary sm" onClick={() => approve(rep, 'approved')}>قبول</button>
                  <button className="btn ghost sm" onClick={() => approve(rep, 'rejected')}>رفض</button>
                  {deleteButton(rep)}
                </span>
              </li>
            ))}
          </ul>}</SearchableList>
        </div>
        <div className="panel">
          <h3 className="panel-title">الناس اللي في الشغل حالاً ({formatNumber(inWork.length)} / {formatNumber(teamReps.filter(r => r.active).length)})</h3>
          <p className="muted small">يظهر فقط المهندسين اللي فاتحين يوم عمل أو متصلين الآن — مربوط بجهازهم.</p>
          <SearchableList label="الفريق في الشغل" items={inWork} text={r=>[r.name,r.email,r.region,r.id]}>{rows=><ul className="rep-list">
            {inWork.length === 0 && <li className="empty">مفيش حد في الشغل دلوقتي — أول ما يفتح يوم عمل هيظهر هنا بعلامة خضراء.</li>}
            {rows.map(rep => (
              <li key={rep.id} className="team-row">
                <span className="dot" style={{ background: rep.color }} aria-hidden="true" />
                <span className="grow"><strong>{rep.name}</strong><small dir="ltr">{rep.email}</small><small>{rep.tracking ? '● في يوم عمل الآن' : '○ متصل'} · {rep.region || 'بدون منطقة'} · {formatNumber(rep.visitsToday)} زيارة اليوم · {rep.shiftStartedAt ? `بدأ ${timeText(rep.shiftStartedAt, timezone)}` : ''}</small>{(rep as any).deviceId ? <small className="mono" dir="ltr">📱 {(rep as any).deviceId.slice(0, 12)}…</small> : null}</span>
                <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {regionButton(rep)}
                  {deviceButton(rep)}
                  {passwordButton(rep)}
                  <button className={rep.active ? 'btn ghost sm' : 'btn primary sm'} onClick={() => toggle(rep)}>{rep.active ? 'إيقاف' : 'تفعيل'}</button>
                  {deleteButton(rep)}
                </span>
              </li>
            ))}
          </ul>}</SearchableList>
          {teamReps.filter(r => !inWork.includes(r) && (r as any).approvalStatus !== 'pending').length > 0 && (
            <>
              <h4 className="muted small" style={{ marginTop: 12 }}>باقي الفريق (خارج يوم عمل)</h4>
              <SearchableList label="باقي الفريق" items={teamReps.filter(r => !inWork.includes(r) && (r as any).approvalStatus !== 'pending')} text={r=>[r.name,r.email,r.region,r.id]}>{rows=><ul className="rep-list muted">
                {rows.map(rep => (
                  <li key={rep.id} className="team-row" style={{ opacity: rep.active ? 0.85 : 0.65 }}>
                    <span className="dot" style={{ background: rep.color }} aria-hidden="true" />
                    <span className="grow"><strong>{rep.name}</strong><small>{rep.region || 'بدون منطقة'}{rep.active ? '' : ' · الحساب متوقف'}</small></span>
                    {regionButton(rep)}
                    {deviceButton(rep)}
                    {passwordButton(rep)}
                    <button className={rep.active ? 'btn ghost sm' : 'btn primary sm'} onClick={() => toggle(rep)}>{rep.active ? 'إيقاف' : 'تفعيل'}</button>
                    {deleteButton(rep)}
                  </li>
                ))}
              </ul>}</SearchableList>
            </>
          )}
          {regionFor && <form className="panel reveal-target" ref={regionForm.ref} tabIndex={-1} onSubmit={event => void saveRegion(event)}>
            <h4>منطقة {regionFor.name}</h4>
            {regionError && <p className="error" role="alert">{regionError}</p>}
            <div className="filters"><label className="field inline"><span>المنطقة الجديدة</span><input required maxLength={80} value={regionValue} onChange={event => setRegionValue(event.target.value)} /></label>
            <button className="btn primary sm" disabled={savingRegion}>حفظ المنطقة</button><button type="button" className="btn ghost sm" onClick={() => setRegionFor(null)}>إلغاء</button></div>
          </form>}
          {passwordFor && (
            <div className="panel reveal-target" ref={passwordPanel.ref} tabIndex={-1} style={{ marginTop: 12, borderColor: '#f0c27a', background: '#fffaf0' }}>
              <h4 className="panel-title">كلمة مرور جديدة لـ {passwordFor.name}</h4>
              <p className="muted small">
                اكتبها له بنفسك بأمان — مفيش استرجاع بالبريد. تغييرها يخرج كل أجهزته من الحساب فورًا،
                فيُغلق يوم عمل مفتوح عليه.
              </p>
              {passwordError && <p className="error" role="alert">{passwordError}</p>}
              <div className="filters">
                <label className="field inline">
                  <span>كلمة المرور</span>
                  <input type="password" dir="ltr" autoComplete="new-password" value={passwordValue}
                    placeholder={minimumPasswordLength === null ? 'كلمة المرور الجديدة' : `${formatNumber(minimumPasswordLength)} أحرف على الأقل`} onChange={event => setPasswordValue(event.target.value)} />
                </label>
                <button className="btn primary sm" onClick={() => void savePassword()} disabled={savingPassword}>
                  {savingPassword ? 'جارٍ الحفظ…' : 'حفظ'}
                </button>
                <button className="btn ghost sm" onClick={() => { setPasswordFor(null); setPasswordValue(''); }}>إلغاء</button>
              </div>
            </div>
          )}
          {actionMessage && <p className="ok-text reveal-target" role="status" ref={teamNotice.ref} tabIndex={-1}>{actionMessage}</p>}
        </div>
      </div>
    </section>
  );
}

/** Whether the second factor is on, and the two halves of turning it on. */
function TwoFactorPanel() {
  const [status, setStatus] = useState<{ enabled: boolean } | null>(null);
  const [password, setPassword] = useState('');
  const [enrolment, setEnrolment] = useState<{ secret: string; uri: string; instructions: string } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const load = useCallback(() => {
    api<{ enabled: boolean }>('/api/me/2fa').then(setStatus).catch(() => setStatus(null));
  }, []);
  useEffect(load, [load]);
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setNote(null);
    try { await work(); } catch (error) { setNote({ kind: 'error', text: error instanceof Error ? error.message : 'فشل الطلب' }); }
    finally { setBusy(false); }
  };
  if (!status) return null;
  return (
    <div className="card">
      <h3>المصادقة الثنائية {status.enabled ? <span className="pill ok">مفعّلة</span> : <span className="pill">غير مفعّلة</span>}</h3>
      {status.enabled ? (
        <>
          <p className="muted">الدخول بحسابك محتاج رمز من تطبيق المصادقة بعد كلمة المرور. إيقافها محتاج كلمة المرور الحالية.</p>
          <form
            className="row"
            onSubmit={event => { event.preventDefault(); void run(async () => {
              await api('/api/me/2fa', { method: 'DELETE', body: JSON.stringify({ password }) });
              setPassword(''); setNote({ kind: 'ok', text: 'اتوقفت المصادقة الثنائية على حسابك.' }); load();
            }); }}
          >
            <input type="password" value={password} placeholder="كلمة المرور الحالية" onChange={e => setPassword(e.target.value)} required />
            <button className="btn danger" disabled={busy || !password}>إيقاف</button>
          </form>
        </>
      ) : enrolment ? (
        <>
          <p className="muted">{enrolment.instructions}</p>
          <p className="mono small">السر: {enrolment.secret}</p>
          {/* Not rendered as a QR image: the URL is what the authenticator needs, and the apps accept
              it pasted or typed, so the screen works without a QR library. */}
          <p className="mono small break">{enrolment.uri}</p>
          <form
            className="row"
            onSubmit={event => { event.preventDefault(); void run(async () => {
              await api('/api/me/2fa/confirm', { method: 'POST', body: JSON.stringify({ code }) });
              setEnrolment(null); setCode(''); setNote({ kind: 'ok', text: 'اتفعّلت المصادقة الثنائية. هتطلب منك الرمز مع كل دخول.' }); load();
            }); }}
          >
            <input inputMode="numeric" value={code} placeholder="الرمز من التطبيق" onChange={e => setCode(e.target.value)} required />
            <button className="btn" disabled={busy || code.trim().length < 6}>تأكيد</button>
          </form>
        </>
      ) : (
        <>
          <p className="muted">حماية إضافية لحسابك: بعد كلمة المرور يطلب رمزًا من تطبيق المصادقة. مطلوبة لحساب مدير.</p>
          <form
            className="row"
            onSubmit={event => { event.preventDefault(); void run(async () => {
              const next = await api<{ secret: string; uri: string; instructions: string }>('/api/me/2fa/enable', { method: 'POST', body: JSON.stringify({ password }) });
              setEnrolment(next); setPassword('');
            }); }}
          >
            <input type="password" value={password} placeholder="كلمة المرور الحالية" onChange={e => setPassword(e.target.value)} required />
            <button className="btn" disabled={busy || !password}>تفعيل</button>
          </form>
        </>
      )}
      {note && <p className={note.kind === 'ok' ? 'ok-text' : 'error'}>{note.text}</p>}
    </div>
  );
}

function DeleteAccountPanel({ user, onDeleted }: { user: User; onDeleted: () => void }) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = !busy && email.trim().toLowerCase() === user.email.toLowerCase();

  async function remove() {
    if (!window.confirm('حذف الحساب نهائيًا؟ سيُحذف حسابك وكل بياناتك (الموقع، أيام عمل، التقارير) ولا يمكن التراجع.')) return;
    setBusy(true); setError(null);
    try {
      await api('/api/me', { method: 'DELETE', body: JSON.stringify({ confirm: true, email: user.email }) });
      onDeleted();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر حذف الحساب.');
    } finally { setBusy(false); }
  }

  return (
    <div className="panel">
      <h3 className="panel-title">حذف الحساب نهائيًا</h3>
      <p className="muted small">
        حق الحذف متاح من داخل التطبيق نفسه (وللطلبات من المتاجر): يُحذف الحساب مع الموقع وأيام عمل
        والزيارات والتقارير فورًا، وتُلغى كل جلساته. اكتب بريد الحساب للتأكيد.
      </p>
      <div className="filters">
        <label className="field inline">
          <span>تأكيد البريد</span>
          <input dir="ltr" value={email} onChange={event => setEmail(event.target.value)} placeholder={user.email} />
        </label>
        <button className="btn danger sm" disabled={!ready} onClick={() => void remove()}>
          {busy ? 'جارٍ الحذف…' : 'حذف الحساب نهائيًا'}
        </button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

function ChangePasswordPanel() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const need = passwordPolicy?.minimumLength ?? null;
  const ready = !busy && current.length > 0 && (need === null ? next.length > 0 : next.length >= need);

  async function save() {
    setBusy(true); setMessage(null);
    try {
      await api('/api/me/password', { method: 'POST', body: JSON.stringify({ currentPassword: current, newPassword: next }) });
      setCurrent(''); setNext('');
      setMessage({ tone: 'ok', text: 'تم تغيير كلمة المرور. كل الأجهزة الأخرى تم تسجيل خروجها.' });
    } catch (e) {
      setMessage({ tone: 'error', text: e instanceof Error ? e.message : 'تعذر تغيير كلمة المرور.' });
    } finally { setBusy(false); }
  }

  return (
    <div className="panel">
      <h3 className="panel-title">كلمة المرور</h3>
      <p className="muted small">
        كلمة مرور المدير {need === null ? 'بشرط السيرفر' : `${formatNumber(need)} أحرف على الأقل`}. بعد التغيير تُلغى جلسات كل الأجهزة الأخرى، وتبقى هذه الجلسة مفتوحة.
      </p>
      <div className="filters">
        <label className="field inline">
          <span>الحالية</span>
          <input type="password" dir="ltr" value={current} onChange={event => setCurrent(event.target.value)} autoComplete="current-password" />
        </label>
        <label className="field inline">
          <span>الجديدة</span>
          <input type="password" dir="ltr" value={next} onChange={event => setNext(event.target.value)} autoComplete="new-password" />
        </label>
        <button className="btn primary sm" disabled={!ready} onClick={() => void save()}>
          {busy ? 'جارٍ الحفظ…' : 'تغيير كلمة المرور'}
        </button>
      </div>
      {message && <p className={message.tone === 'ok' ? 'muted small' : 'error'} role="status">{message.text}</p>}
    </div>
  );
}

function Account({ user, overview, onDeleted }: { user: User; overview: Overview | null; onDeleted: () => void }) {
  return (
    <section className="page">
      <header className="page-head"><div><h2>الحساب والخصوصية</h2><p className="muted">بياناتك وسياسة جمع الموقع.</p></div></header>
      <div className="two-col">
        <div className="panel">
          <h3 className="panel-title">بيانات الحساب</h3>
          <dl className="account-dl">
            <div><dt>الاسم</dt><dd>{user.name}</dd></div>
            <div><dt>البريد</dt><dd dir="ltr">{user.email}</dd></div>
            <div><dt>الدور</dt><dd>{user.role === 'admin' ? 'متابعة (مدير)' : 'مهندس مبيعات'}</dd></div>
            <div><dt>المنطقة</dt><dd>{user.region || '—'}</dd></div>
          </dl>
          <p className="muted small">تصدير المؤشرات متاح من صفحة «الأداء والمؤشرات» كملف Excel (.xlsx) يفتح مباشرة بالعربي.</p>
        </div>
        <div className="panel prose">
          <h3 className="panel-title">الخصوصية والاحتفاظ</h3>
          <ul>
            <li>لا يبدأ التتبع إلا بعد موافقة صريحة داخل التطبيق، ويظهر مؤشر دائم أثناء التسجيل.</li>
            <li>
              تُرسل النقاط في دفعات كل ثانية تقريبًا.{' '}
              {overview
                ? <>تُحذف تلقائيًا بعد <b>{formatNumber(overview.retentionDays)}</b> يومًا.</>
                : <span className="muted">مدة الاحتفاظ غير متاحة حاليًا.</span>}
            </li>
            <li>المسافات تقديرية لأغراض المتابعة، ولا تُستخدم كأساس وحيد للرواتب أو البدلات.</li>
            <li>العمليات الحساسة تُسجل في سجل تدقيق بلا حذف تلقائي، وقد يتضمن إحداثيات بدء يوم عمل ومعرّف الجهاز وبيانات أخرى. راجع سياسة الخصوصية وإعدادات الحماية.</li>
          </ul>
          <p className="muted small">المنطقة الزمنية: {overview?.timezone ?? 'Africa/Cairo'} · إصدار الموافقة: 1.0</p>
          <p><a className="btn ghost sm" href="/privacy" target="_blank" rel="noreferrer">سياسة الخصوصية المنشورة (رابط عام)</a></p>
        </div>
      </div>
      <ChangePasswordPanel />
      <TwoFactorPanel />
      <DeleteAccountPanel user={user} onDeleted={onDeleted} />
    </section>
  );
}
