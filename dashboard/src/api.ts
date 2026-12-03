import { dashboardReadWithDeadline, ReadTimeoutError } from './readDeadline';

const TOKEN_KEY = 'mandoub.token';
export const API_AUTH_REQUIRED_EVENT = 'mandoub:auth-required';
export const API_SESSION_CHANGED_EVENT = 'mandoub:session-changed';
let boundToken: string | null | undefined;
let sessionGeneration = 0;
export const getSessionGeneration = () => sessionGeneration;

export class ApiError extends Error {
  status: number;
  /** The server's machine-readable reason (`TOTP_REQUIRED`, `TOTP_INVALID`, `LAST_ADMIN`, …). */
  code?: string;
  /**
   * Figures the server attached to a refusal, when the refusal is a question rather than an answer.
   *
   * `OVER_CEILING` carries the ceiling so the screen can show what the amount was measured against
   * and ask a second, deliberate question; without it the operator sees a number and no context.
   */
  details?: Record<string, unknown>;
  constructor(message: string, status: number, code?: string, details?: Record<string, unknown>) {
    super(message); this.status = status; if (code) this.code = code; if (details) this.details = details;
  }
}
export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (token: string | null) => {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  boundToken = token; sessionGeneration++;
};
/** End this tab's session without deleting a newer token installed in another tab. */
export const clearBoundSession = () => {
  if (boundToken !== undefined && getToken() === boundToken) localStorage.removeItem(TOKEN_KEY);
  boundToken = null; sessionGeneration++;
};
export const unbindSession = () => { boundToken = null; sessionGeneration++; };
const stale = () => new ApiError('الرد يخص جلسة سابقة؛ راجع النتيجة قبل تكرار العملية.', 0, 'STALE_SESSION_RESPONSE');
const authEntry = (path: string) => path.startsWith('/api/auth/login') || path.startsWith('/api/auth/oauth');

async function apiResponse(path: string, init: RequestInit = {}, fallbackMessage = 'فشل الطلب'): Promise<Response> {
  const entry = authEntry(path);
  const stored = getToken();
  if (!entry && boundToken === undefined) boundToken = stored;
  if (!entry && stored !== boundToken) {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(API_SESSION_CHANGED_EVENT));
    throw new ApiError('الجلسة اتغيرت في تبويب آخر. سجّل الدخول من جديد قبل المتابعة.', 0, 'SESSION_CHANGED');
  }
  const token = entry ? null : boundToken ?? null;
  const generation = sessionGeneration;
  const stillCurrent = () => generation === sessionGeneration && getToken() === token;
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (token) headers.set('X-Mandoub-Token', token);
  headers.set('X-Mandoub-Client', 'admin');
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers, credentials: 'include', cache: 'no-store' });
  } catch (error) {
    if (!entry && !stillCurrent()) throw stale();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    const changesData = init.method && !['GET', 'HEAD'].includes(init.method.toUpperCase()) && !path.startsWith('/api/auth/login') && !path.startsWith('/api/auth/oauth');
    throw new ApiError(changesData
      ? 'تعذر الاتصال بالسيرفر. ممكن يكون الطلب اتحفظ؛ راجع النتيجة قبل ما تكرره.'
      : 'تعذر الاتصال بالسيرفر. راجع الإنترنت وحاول تاني.', 0, 'NETWORK_ERROR');
  }
  if (init.signal?.aborted) throw new DOMException('Request cancelled', 'AbortError');
  if (!entry && !stillCurrent()) throw stale();
  const isJson = (res.headers.get('content-type') || '').includes('application/json');
  if (!res.ok) {
    const body = isJson ? await res.json().catch(() => null) : null;
    if (init.signal?.aborted) throw new DOMException('Request cancelled', 'AbortError');
    if (!entry && !stillCurrent()) throw stale();
    const code = typeof body?.code === 'string' ? body.code : undefined;
    const invalidSession = res.status === 401 || code === 'CLIENT_ROLE_MISMATCH';
    if (invalidSession && !entry) {
      clearBoundSession();
      if (typeof window !== 'undefined') window.dispatchEvent(new Event(API_AUTH_REQUIRED_EVENT));
    }
    // The response body is passed along: a refusal like OVER_CEILING carries the figures the screen
    // needs to ask its follow-up question.
    throw new ApiError(body?.error || `${fallbackMessage} (${res.status})`, res.status, code, body && typeof body === 'object' ? body : undefined);
  }
  return res;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const generation = sessionGeneration, token = getToken();
  const execute = async (signal?: AbortSignal) => {
    const res = await apiResponse(path, signal ? { ...init, signal } : init);
    const isJson = (res.headers.get('content-type') || '').includes('application/json');
    const result = await (isJson ? res.json() : res.text());
    if (!authEntry(path) && (generation !== sessionGeneration || token !== getToken())) throw stale();
    return result as T;
  };
  const method = (init.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return execute();
  try { return await dashboardReadWithDeadline(signal => execute(signal), init.signal); }
  catch (error) {
    if (error instanceof ReadTimeoutError) throw new ApiError('انتهت مهلة تحميل البيانات. راجع الاتصال وحاول تاني.', 0, 'READ_TIMEOUT');
    throw error;
  }
}

/** Authenticated file download that shares the same 401/session handling as JSON requests. */
export async function apiBlob(path: string, init: RequestInit = {}, fallbackMessage = 'فشل الطلب'): Promise<Blob> {
  const generation = sessionGeneration, token = getToken();
  const execute = async (signal?: AbortSignal) => {
    const blob = await (await apiResponse(path, signal ? { ...init, signal } : init, fallbackMessage)).blob();
    if (!authEntry(path) && (generation !== sessionGeneration || token !== getToken())) throw stale();
    return blob;
  };
  const method = (init.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return execute();
  try { return await dashboardReadWithDeadline(signal => execute(signal), init.signal); }
  catch (error) {
    if (error instanceof ReadTimeoutError) throw new ApiError('انتهت مهلة تنزيل الملف. راجع الاتصال وحاول تاني.', 0, 'READ_TIMEOUT');
    throw error;
  }
}

export const post = <T>(path: string, body: unknown) => api<T>(path, { method: 'POST', body: JSON.stringify(body) });
/** Only for operations durably saved with their original ID before sending. A timeout is an
 * unknown result, not proof of failure; the caller must keep the saved operation for retry. */
export async function postSaved<T>(path: string, body: unknown): Promise<T> {
  try { return await dashboardReadWithDeadline(signal => api<T>(path, { method:'POST', body:JSON.stringify(body), signal })); }
  catch (error) {
    if (error instanceof ReadTimeoutError) throw new ApiError('انتهت مهلة تأكيد العملية. قد تكون اتحفظت؛ لا تكررها وراجع العملية المعلقة.',0,'WRITE_TIMEOUT');
    throw error;
  }
}
export const patch = <T>(path: string, body: unknown) => api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
/**
 * A destructive call. `body` is sent when the endpoint requires an explicit confirmation — the
 * server refuses a delete that arrives without one, so a stale page cannot erase a record.
 */
export const del = <T>(path: string, body?: unknown) => api<T>(path, {
  method: 'DELETE', ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
