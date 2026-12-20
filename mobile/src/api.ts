import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { getToken, setToken, clearTokenIfMatches, getOfflineSession, saveOfflineSession, updateOfflineSessionExpiry, updateOfflineSessionUser } from './storage';
import { isOfflineSessionExpired } from './offlineSessionPolicy';
import { getBootInfo } from '../modules/offline-boot-identity';
import { isConfirmedOrderResponse } from './orderDelivery';
import { confirmedCheckIn, confirmedCheckOut, confirmedDailyReport, confirmedIdleReport, confirmedReport } from './actionConfirmation';
import { networkMessage } from './networkMessage';
import { readWithDeadline } from './readDeadline';
import type { Customer, DailyReportInput, GeoPoint, OrderInput, OrderView, Product, ReportInput, RepSummary, RouteResponse, Shift, ShiftResponse, User, Visit, VisitInput } from './types';

export class ApiError extends Error {
  status: number;
  /**
   * The server's machine-readable reason when it sends one (`CLOCK_SKEW`,
   * `DAILY_REPORT_EXISTS`, `GPS_REQUIRED`, …). Without it a caller can only guess from the
   * status code, and a batch of GPS fixes rejected for a fast phone clock looked exactly like
   * a batch of corrupt fixes.
   */
  code?: string;
  constructor(message: string, status: number, code?: string) { super(message); this.status = status; if (code) this.code = code; }
}
function resolveBase(): string {
  const configured = (Constants.expoConfig?.extra as { apiUrl?: string } | undefined)?.apiUrl || process.env.EXPO_PUBLIC_API_URL || '';
  if (configured) return configured.replace(/\/$/, '');
  if (Platform.OS === 'web') return '';
  // Development: use the same host as the Metro server, on the API port.
  const host = Constants.expoConfig?.hostUri?.split(':')[0];
  return host ? `http://${host}:3000` : '';
}
export const API_BASE = resolveBase();
/**
 * A build with no server address is a packaging mistake, not a dropped connection. It used to
 * fall back to `http://127.0.0.1:3000`, so a released app silently reported "لا يوجد اتصال"
 * forever; the app now refuses to pretend and says the build is not configured.
 */
export const UNCONFIGURED = API_BASE === '' && Platform.OS !== 'web';

/**
 * A network failure cannot tell us whether the server committed a write. Queueing callers
 * report local persistence only after it succeeds; other callers must verify before repeating.
 */
// Bind this runtime to the session it displayed. Another tab may replace localStorage, but
// it must never silently turn this tab's actions into actions by the other account.
let boundToken: string | null | undefined;
// Distinguishes even two logins to the same account; old asynchronous work must not own the new session.
let sessionGeneration = 0;
const sessionInvalidationListeners = new Set<(token: string | null) => void>();
const sessionExpiryListeners = new Set<(expiresAt: number, expiresAtMonotonicMs: number | null) => void>();
let lastVerifiedSession: { token: string; expiresAt: number; remainingMs: number | null } | null = null;
export const getSessionGeneration = () => sessionGeneration;
export const onSessionExpiryUpdated = (listener: (expiresAt: number, expiresAtMonotonicMs: number | null) => void) => {
  sessionExpiryListeners.add(listener);
  return () => { sessionExpiryListeners.delete(listener); };
};
export const onSessionInvalidated = (listener: (token: string | null) => void) => {
  sessionInvalidationListeners.add(listener);
  return () => { sessionInvalidationListeners.delete(listener); };
};
export async function clearCurrentSession(): Promise<void> {
  const generation = ++sessionGeneration;
  const expected = boundToken === undefined ? await getToken() : boundToken;
  if (generation !== sessionGeneration) return;
  boundToken = null;
  lastVerifiedSession = null;
  await clearTokenIfMatches(expected);
}
async function request<T>(path: string, init: RequestInit = {}, expectedToken?: string, options: { safeWriteDeadline?: boolean; readDeadlineMs?: number } = {}): Promise<T> {
  const generation = sessionGeneration;
  const loginRequest = path === '/api/auth/login' || path === '/api/auth/oauth';
  const current = await getToken();
  const requestBootInfo = getBootInfo();
  if (!loginRequest && generation !== sessionGeneration) throw new ApiError('الجلسة اتغيرت قبل إرسال الطلب.', 0, 'STALE_SESSION_RESPONSE');
  if (boundToken === undefined && !loginRequest) boundToken = current;
  if (!loginRequest && current !== boundToken) throw new ApiError('الجلسة اتغيرت في تبويب آخر. سجّل الدخول من جديد قبل المتابعة.', 401, 'SESSION_CHANGED');
  if (expectedToken !== undefined && (current !== expectedToken || boundToken !== expectedToken)) throw new ApiError('الجلسة اتغيرت؛ البيانات محفوظة لحسابها ولم تُرسل.', 401, 'SESSION_CHANGED');
  const token = loginRequest ? null : boundToken;
  if (token) {
    const savedSession = await getOfflineSession(token);
    if (savedSession && isOfflineSessionExpired(savedSession, getBootInfo())) {
      await clearTokenIfMatches(token);
      if (boundToken === token) boundToken = null;
      lastVerifiedSession = null;
      for (const listener of sessionInvalidationListeners) listener(token ?? null);
      throw new ApiError('انتهت مدة الجلسة. اتصل بالإنترنت وسجّل الدخول من جديد.', 401, 'SESSION_EXPIRED');
    }
  }
  const headers: Record<string, string> = { Accept: 'application/json', 'X-Mandoub-Client': 'rep', ...(init.headers as Record<string, string> | undefined) };
  if (token) headers['X-Mandoub-Token'] = token;
  if (init.body) headers['Content-Type'] = 'application/json';
  // Only explicitly opted-in writes can time out: their caller must persist the same action
  // before sending and preserve it if the response is uncertain.
  let res: Response, body: any;
  try {
    const read = async (signal?: AbortSignal) => {
      const response = await fetch(`${API_BASE}${path}`, { ...init, headers, ...(signal ? { signal } : {}) });
      const isJson = (response.headers.get('content-type') || '').includes('application/json');
      return { response, body: isJson ? await response.json().catch(() => null) : null };
    };
    const method = (init.method || 'GET').toUpperCase();
    const result = method === 'GET' || method === 'HEAD' || options.safeWriteDeadline ? await readWithDeadline(signal => read(signal), options.readDeadlineMs) : await read();
    res = result.response; body = result.body;
  } catch {
    throw new ApiError(networkMessage(path, init.method), 0);
  }
  if (!res.ok) {
    if (res.status === 401 && !loginRequest) {
      // A response from an earlier login must not invalidate the current token. Treat it as
      // an uncertain old request so callers do not mistake it for the current session expiring.
      if (generation !== sessionGeneration || boundToken !== token) throw new ApiError('الرد يخص جلسة سابقة؛ راجع العملية قبل تكرارها.', 0, 'STALE_SESSION_RESPONSE');
      await clearTokenIfMatches(token ?? null);
      if (generation !== sessionGeneration || boundToken !== token) throw new ApiError('الرد يخص جلسة سابقة؛ راجع العملية قبل تكرارها.', 0, 'STALE_SESSION_RESPONSE');
      boundToken = null;
      for (const listener of sessionInvalidationListeners) listener(token ?? null);
    }
    const code = typeof body?.code === 'string' ? body.code : undefined;
    throw new ApiError(body?.error || `فشل الطلب (${res.status})`, res.status, code);
  }
  const expiresAt = Number(res.headers.get('X-Mandoub-Session-Expires-At'));
  const remainingMs = Number(res.headers.get('X-Mandoub-Session-Remaining-Ms'));
  const responseBootInfo = getBootInfo();
  const sameBootClock = requestBootInfo && responseBootInfo?.id === requestBootInfo.id;
  const requestElapsedMs = sameBootClock ? Math.max(0, responseBootInfo.elapsedMs - requestBootInfo.elapsedMs) : null;
  const trustedRemainingMs = requestElapsedMs === null ? null : Math.max(0, remainingMs - requestElapsedMs);
  const validExpiry = Number.isSafeInteger(expiresAt) && Number.isSafeInteger(remainingMs)
    && trustedRemainingMs !== null && trustedRemainingMs > 0;
  const responseToken = loginRequest && typeof body?.token === 'string' ? body.token : token;
  if (responseToken && validExpiry) {
    lastVerifiedSession = { token: responseToken, expiresAt, remainingMs: trustedRemainingMs };
    if (!loginRequest) {
      try { await updateOfflineSessionExpiry(responseToken, expiresAt, trustedRemainingMs); }
      catch (error) { console.warn('[session] could not persist the verified expiry', error); }
      const savedSession = await getOfflineSession(responseToken);
      for (const listener of sessionExpiryListeners) listener(expiresAt, savedSession?.expiresAtMonotonicMs ?? null);
    }
  } else if (loginRequest && typeof body?.token === 'string' && Number.isSafeInteger(body?.expiresAt)) {
    lastVerifiedSession = { token: body.token, expiresAt: body.expiresAt, remainingMs: null };
  }
  return body as T;
}
export const post = <T>(path: string, data: unknown, expectedToken?: string) =>
  request<T>(path, { method: 'POST', body: JSON.stringify(data) }, expectedToken);
export const get = <T>(path: string) => request<T>(path, { method: 'GET' });
/**
 * Erases the signed-in account on the server. The email acts as the confirmation step the
 * stores expect, exactly like the dashboard form.
 */
export const changeMyPassword = (currentPassword: string, newPassword: string) =>
  request<{ ok: true }>('/api/me/password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) });

export const deleteMyAccount = (email: string) =>
  request<{ ok: true }>('/api/me', { method: 'DELETE', body: JSON.stringify({ confirm: true, email }) });

/**
 * الطلبية بتتبعت من غير GPS ومن غير وردية: هي وعد بالكميات مش بحركة — والضغط نفسه معناه «ابعت»،
 * فالطابور هنا بيستقبل نفس الجسم لو الشبكة قطعت، والسيرفر بيقبل إعادة الإرسال من غير ما يضاعف.
 */
export async function createOrder(order: OrderInput, expectedToken?: string) {
  // The caller saves this exact order and ID before reaching this opt-in timeout.
  const result = await request<{ order: OrderView; duplicate: boolean }>('/api/orders', { method: 'POST', body: JSON.stringify(order) }, expectedToken, { safeWriteDeadline: true });
  if (!isConfirmedOrderResponse(order, result)) {
    throw new ApiError('تعذر التأكد من بيانات الطلبية عند المكتب. راجع المكتب قبل إعادة إرسالها.', 503, 'ORDER_CONFIRMATION_UNCERTAIN');
  }
  return result;
}
export const myOrders = () => get<{ orders: OrderView[] }>('/api/orders?limit=50');
export type OrderInvoiceNotice = { orderId: string; customerName: string; createdAt: number };
export const orderInvoiceNotices = () => get<{ notices: OrderInvoiceNotice[] }>('/api/me/order-invoice-notices');
export const readOrderInvoiceNotice = (orderId:string) => post<{ok:true}>(`/api/me/order-invoice-notices/${encodeURIComponent(orderId)}/read`, {});

export async function login(email: string, password: string) {
  const res = await post<{ token: string; expiresAt: number; user: User }>('/api/auth/login', { email: email.trim().toLowerCase(), password });
  ++sessionGeneration;
  boundToken = res.token;
  await setToken(res.token);
  const verified = lastVerifiedSession?.token === res.token ? lastVerifiedSession : null;
  if (!verified) lastVerifiedSession = { token: res.token, expiresAt: res.expiresAt, remainingMs: null };
  try { await saveOfflineSession(res.user, res.token, res.expiresAt, verified?.remainingMs ?? undefined); }
  catch (error) { console.warn('[session] could not persist the offline session', error); }
  const savedSession = await getOfflineSession(res.token);
  for (const listener of sessionExpiryListeners) listener(res.expiresAt, savedSession?.expiresAtMonotonicMs ?? null);
  return res.user;
}
/**
 * Password lengths the server will accept, learned from the session.
 *
 * The mobile settings screen printed «١٠ أحرف» as a literal while the server owned the rule.
 * `null` means it has not been read yet, and the screen says so instead of quoting a number it
 * cannot check.
 */
export interface PasswordPolicy { minimumLength: number; adminMinimumLength: number; repMinimumLength: number }
let passwordPolicy: PasswordPolicy | null = null;
export const getPasswordPolicy = (): PasswordPolicy | null => passwordPolicy;
export async function me() {
  const result = await request<{ user: User; passwordPolicy?: PasswordPolicy }>('/api/auth/me', { method: 'GET' }, undefined, { readDeadlineMs: 5000 });
  passwordPolicy = result.passwordPolicy && Number.isInteger(result.passwordPolicy.minimumLength) ? result.passwordPolicy : null;
  const token = await getToken();
  if (token && lastVerifiedSession?.token === token) {
    try { await updateOfflineSessionUser(token, result.user); }
    catch (error) { console.warn('[session] could not persist the verified session', error); }
  }
  return result.user;
}
/** A queued action may only travel with a token verified for its saved owner. */
export async function verifiedOwnerToken(owner: string): Promise<string> {
  const token = await getToken();
  if (!token) throw new ApiError('سجّل الدخول بالحساب صاحب البيانات لمزامنتها.', 401);
  const result = await request<{user:User}>('/api/auth/me', {}, token);
  if (result?.user?.id !== owner) throw new ApiError('البيانات المحفوظة تخص حسابًا آخر؛ لم تُرسل.', 401, 'SESSION_CHANGED');
  return token;
}
export async function logout(): Promise<void> {
  const token = await getToken();
  await clearCurrentSession();
  if (!token) return;
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Mandoub-Client': 'rep',
    'X-Mandoub-Token': token,
  };
  void readWithDeadline(signal => fetch(`${API_BASE}/api/auth/logout`, {
    method: 'POST',
    headers,
    body: '{}',
    signal,
  }), 5_000).catch(() => undefined);
}
/**
 * The poll the app makes every fifteen seconds while it is open.
 *
 * The counts travel with it — `pending` and `rejected` items in the device outbox — because an
 * order or a visit the server refused otherwise sits on the phone with nothing on the office side
 * showing that it exists. See `recordOutbox` on the server; a build that sends nothing is read as
 * «unknown», not as «all clear».
 */
export const shiftState = (outbox?: { pending: number; rejected: number }) => get<ShiftResponse>(
  `/api/me/shift?snapshot=0${outbox ? `&pending=${outbox.pending}&rejected=${outbox.rejected}` : ''}`);
export async function startShift(consentVersion: string, location: { lat: number; lng: number; accuracy: number | null }, deviceId: string, deviceName?: string) {
  return post<{ shift: Shift }>('/api/shifts/start', { consentVersion, location, deviceId, deviceName });
}
export async function stopShift(shiftId: string) {
  const result = await post<{ ok: true; shiftId: string }>('/api/shifts/stop', { shiftId });
  if (result?.ok !== true || result.shiftId !== shiftId)
    throw new ApiError('تعذر التأكد من إنهاء الوردية المطلوبة. حدّث الشاشة وراجع حالة التتبع.', 503, 'SHIFT_CONFIRMATION_UNCERTAIN');
  return result;
}
/**
 * The justification carries its own ID so a lost reply can be retried. Without it the office got a
 * second «سكون» row for one stop — the exact number a manager reads as a pattern.
 */
export async function reportIdle(id: string, reason: string, location: { lat: number; lng: number; accuracy: number | null }, deviceId: string) {
  const result = await request<{ id: string; idleMinutes: number; duplicate: boolean }>('/api/shifts/idle',
    { method: 'POST', body: JSON.stringify({ id, reason, location, deviceId }) }, undefined, { safeWriteDeadline: true });
  if (!confirmedIdleReport(id, result))
    throw new ApiError('تعذر التأكد من وصول تبرير الوقوف. لا تكرره؛ حدّث الشاشة وراجع مدير المتابعة.', 503, 'IDLE_CONFIRMATION_UNCERTAIN');
  return result;
}
/** Which social sign-ins this server can actually verify (it owns the client ids, not the app). */
export const authProviders = () =>
  get<{ google: boolean; apple: boolean }>('/api/auth/providers').catch(() => ({ google: false, apple: false }));

/**
 * Exchanges a Google/Apple ID token for a session. The token is the proof; the account must
 * already exist on the server, so a personal Google account cannot create itself access.
 */
export async function oauthLogin(provider: 'google' | 'apple', idToken: string, name?: string) {
  const res = await post<{ token: string; expiresAt: number; user: User }>('/api/auth/oauth', { provider, idToken, name });
  ++sessionGeneration;
  boundToken = res.token;
  await setToken(res.token);
  const verified = lastVerifiedSession?.token === res.token ? lastVerifiedSession : null;
  if (!verified) lastVerifiedSession = { token: res.token, expiresAt: res.expiresAt, remainingMs: null };
  try { await saveOfflineSession(res.user, res.token, res.expiresAt, verified?.remainingMs ?? undefined); }
  catch (error) { console.warn('[session] could not persist the offline session', error); }
  const savedSession = await getOfflineSession(res.token);
  for (const listener of sessionExpiryListeners) listener(res.expiresAt, savedSession?.expiresAtMonotonicMs ?? null);
  return res.user;
}
// Used only by the durable GPS outbox. A timed-out batch stays queued with its original point IDs.
export const pushLocations = (points: GeoPoint[], expectedToken?: string) =>
  request<{ accepted: number; duplicates: number }>('/api/locations', { method: 'POST', body: JSON.stringify({ points }) }, expectedToken, { safeWriteDeadline: true });
export async function sendReport(report: ReportInput, expectedToken?: string) {
  // Only used by the durable report outbox, which saved this report before sending.
  const result = await request<{ report: { id: string }; duplicate: boolean }>('/api/reports', { method: 'POST', body: JSON.stringify(report) }, expectedToken, { safeWriteDeadline: true });
  if (!confirmedReport(report, result)) throw new ApiError('تعذر التأكد من التقرير المحفوظ. لا تكرره، وراجع المكتب.', 503, 'ACTION_CONFIRMATION_UNCERTAIN');
  return result;
}
export async function sendDailyReport(report: DailyReportInput, expectedToken?: string) {
  const result = await request<{ report: { id: string }; duplicate: boolean }>('/api/daily-reports', { method: 'POST', body: JSON.stringify(report) }, expectedToken, { safeWriteDeadline: true });
  if (!confirmedDailyReport(report, result)) throw new ApiError('تعذر التأكد من التقرير اليومي المحفوظ. لا تكرره، وراجع المكتب.', 503, 'ACTION_CONFIRMATION_UNCERTAIN');
  return result;
}
export const myReports = () => get<{ reports: ReportInput[] }>('/api/reports');
export const myDailyReports = () => get<{ reports: unknown[] }>('/api/daily-reports');
export const presence = () => post<{ ok: true }>('/api/presence', {});
export const registerPushToken = (data: { token: string; platform: 'ios' | 'android'; deviceId: string }) =>
  post<{ ok: true }>('/api/push/token', data);
export const pushStatus = () => get<{ enabled: boolean }>('/api/push/status');
export const disablePush = (deviceId: string) =>
  request<{ ok: true }>('/api/push/token', { method: 'DELETE', body: JSON.stringify({ deviceId }) });
export const reportMockLocation = (shiftId: string, deviceId: string) =>
  post<{ ok: true; duplicate?: boolean }>('/api/security/mock-location', { shiftId, deviceId });

export const mySummary = (date?: string) => get<RepSummary>(`/api/me/summary${date ? `?date=${date}` : ''}`);
export const myVisits = (date?: string) => get<{ visits: Visit[] }>(`/api/visits${date ? `?date=${date}` : ''}`);
/**
 * The engineers's own slice of the company's customer book — the list a visit is booked from. The
 * server scopes it by session (this endpoint never returns another man's customers) and leaves out
 * the customers the office stopped. Read-only on purpose: adding and moving customers is the office's
 * job, on the dashboard.
 */
export async function myCustomers(): Promise<{ customers: Customer[] }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const customers: Customer[] = [];
      const limit = 500;
      let revision: string | undefined;
      for (let offset = 0; offset <= 1_000_000; offset += limit) {
        const version = offset && revision !== undefined ? `&revision=${encodeURIComponent(revision)}` : '';
        const page = await get<{ customers: Customer[]; hasMore?: boolean; revision?: string }>(`/api/customers?limit=${limit}&offset=${offset}${version}`);
        if (!Array.isArray(page?.customers)) throw new Error('تعذر قراءة قائمة العملاء كاملة.');
        if (!offset) revision = page.revision;
        customers.push(...page.customers);
        if (page.hasMore === undefined && page.customers.length === limit) throw new Error('تعذر التأكد من اكتمال العملاء؛ حدّث السيرفر.');
        if (!page.hasMore) return { customers };
        if (!page.customers.length) throw new Error('تعذر إكمال تحميل قائمة العملاء.');
      }
      throw new Error('قائمة العملاء أكبر من الحد المتاح للتحميل.');
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'CUSTOMERS_CHANGED' || attempt === 2) throw error;
    }
  }
  throw new Error('تعذر تحميل العملاء كاملة.');
}
/**
 * قائمة الأصناف — للقراءة في الميدان.
 *
 * No prices arrive on a phone session, and that is the whole design: «بقدّم إيه» question is answered
 * here, «بكام» is answered by the office. Cached the way the customer book is, because the question gets
 * asked in a farm with two bars of signal.
 */
export async function myProducts(): Promise<{ products: Product[] }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const products: Product[] = [];
      let revision: string | undefined;
      for (let offset = 0; offset <= 1_000_000; offset += 300) {
        const query = offset ? `?offset=${offset}${revision === undefined ? '' : `&revision=${encodeURIComponent(revision)}`}` : '';
        const page = await get<{ products: Product[]; hasMore?: boolean; revision?: string }>(`/api/products${query}`);
        if (!Array.isArray(page?.products)) throw new Error('تعذر قراءة قائمة الأصناف كاملة.');
        if (!offset) revision = page.revision;
        products.push(...page.products);
        if (page.hasMore === undefined && page.products.length === 300) throw new Error('تعذر التأكد من اكتمال الأصناف؛ حدّث السيرفر.');
        if (!page.hasMore) return { products };
        if (!page.products.length) throw new Error('تعذر إكمال تحميل الأصناف.');
      }
      throw new Error('قائمة الأصناف أكبر من الحد المتاح للتحميل.');
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'PRODUCTS_CHANGED' || attempt === 2) throw error;
    }
  }
  throw new Error('تعذر تحميل الأصناف كاملة.');
}
export const myRoute = (userId: string, date?: string) => get<RouteResponse>(`/api/reps/${userId}/route${date ? `?date=${date}` : ''}`);
/**
 * `recordedAt` is the instant the visit was recorded; replay sends it after a saved attempt.
 * A live request lets the server stamp its own clock. Both paths save first, so a timeout can
 * safely leave the same ID on the phone for confirmation and retry.
 */
export async function checkInVisit(visit: VisitInput & { recordedAt?: number }, expectedToken?: string) {
  const result = await request<{ visit: Visit; duplicate: boolean; recordedOffline?: boolean }>('/api/visits/check-in', { method: 'POST', body: JSON.stringify(visit) }, expectedToken, { safeWriteDeadline: true });
  if (!confirmedCheckIn(visit, result)) throw new ApiError('تعذر التأكد من تسجيل الزيارة. لا تكررها، وراجع المكتب.', 503, 'ACTION_CONFIRMATION_UNCERTAIN');
  return result;
}
export interface CheckOutBody {
  outcome: string; notes: string; amount: number | null;
  location: { lat: number; lng: number; accuracy: number | null } | null;
  recordedAt?: number; requestId?: string; requestCapturedAt?: number;
}
export async function checkOutVisit(id: string, body: CheckOutBody, expectedToken?: string) {
  const result = await request<{ visit: Visit; duplicate: boolean; recordedLate?: boolean }>(`/api/visits/${id}/check-out`, { method: 'POST', body: JSON.stringify(body) }, expectedToken, { safeWriteDeadline: true });
  if (!confirmedCheckOut(id, body, result)) throw new ApiError('تعذر التأكد من حفظ نتيجة الزيارة. لا تكررها، وراجع المكتب.', 503, 'ACTION_CONFIRMATION_UNCERTAIN');
  return result;
}

/* ---------------------------------------------- تحصيل الميدان: طلب بيتأكده المكتب */

export type FieldCollection = {
  id: string; customerId: string; customerName: string; amount: number; note: string;
  status: 'pending' | 'approved' | 'rejected'; decidedByName?: string; decidedAt?: number | null;
  /** ليه المكتب رفض. فاضي على الطلبات المعلّقة، وبيظهر للمهندس في قائمته. */
  reason?: string;
  receiptId?: string | null; createdAt: number; hasImage?: boolean;
};

/**
 * بيسجّل اللي المهندس قبضه، من غير ما يلمس حساب العميل. المكتب بس هو اللي بيأكّد،
 * والتأكيد هو اللي بيسجل الدفعة. الطلب المعلّق ما بيغيّرش أي رصيد.
 */
export const createFieldCollection = (input: { id: string; customerId: string; amount: number; note?: string; receiptImage?: string | null }) =>
  post<{ ok: true; duplicate: boolean; requestId: string; collection: FieldCollection }>('/api/field-collections', input);

export const myFieldCollections = () => get<{ collections: FieldCollection[] }>('/api/field-collections/mine');

export const cancelFieldCollection = (id: string) =>
  request<{ ok: true; state: string; requestId: string }>(`/api/field-collections/${encodeURIComponent(id)}`, { method: 'DELETE' });

/**
 * العميل الجديد اللي المهندس بيجيبه: بيتسجّل في السيرفر باسمه هو — الإسناد ذاتي، ونوع السعر
 * والمكتب بيقرروا بعد كده. الطلب بيرجع العميل عشان القائمة تتحدّث فورًا.
 */
export const createCustomer = (input: { name: string; phone?: string; governorate?: string; district?: string; village?: string; notes?: string }) =>
  post<{ customer: Customer }>('/api/customers', input);

/** صنف واحد في شاشة «المخزن»: الكمية من المخازن مباشرة، لحظة القراءة. */
export type AvailableItem = { id: string; name: string; category: string; unit: string; unitSize: string; qty: number };

/**
 * الرصيد المتاح لايف من السيرفر — نفس أرقام شاشة المكتب، من غير تخزين محلي: المهندس بيراجع
 * الاستوك وهو عايزه الآن، مش نسخة امتحنت من أسبوع.
 */
export const availableStock = () => get<{ items: AvailableItem[] }>('/api/warehouse/available');
