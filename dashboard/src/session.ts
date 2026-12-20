import { api, apiBlob, post, setToken, getToken, getSessionGeneration, clearBoundSession, ApiError } from './api';
import type { User } from './types';

/** `code` is the six-digit second factor, sent only on the second attempt. */
export async function login(email: string, password: string, code?: string) {
  const generation = getSessionGeneration(), token = getToken();
  const res = await post<{ token: string; expiresAt: number; user: User }>('/api/auth/login',
    code ? { email, password, code } : { email, password });
  if (generation !== getSessionGeneration() || token !== getToken()) throw new ApiError('رد الدخول يخص جلسة سابقة؛ حاول مرة أخرى.', 0, 'STALE_SESSION_RESPONSE');
  setToken(res.token);
  return res.user;
}
/**
 * Password lengths the server will accept, published with the session.
 *
 * `null` means the answer did not arrive. Callers render their own fallback text rather than a
 * number, because a screen that prints a stale minimum is exactly what this replaced.
 */
export interface PasswordPolicy { minimumLength: number; adminMinimumLength: number; repMinimumLength: number }
export let passwordPolicy: PasswordPolicy | null = null;
export async function me(): Promise<User | null> {
  if (!getToken()) return null;
  try {
    const result = await api<{ user: User; passwordPolicy?: PasswordPolicy }>('/api/auth/me');
    passwordPolicy = result.passwordPolicy && Number.isInteger(result.passwordPolicy.minimumLength) ? result.passwordPolicy : null;
    return result.user;
  }
  catch { return null; }
}
export async function logout(): Promise<boolean> {
  const token = getToken(), generation = getSessionGeneration();
  try { await post('/api/auth/logout', {}); } catch { /* local logout still works offline */ }
  if (generation !== getSessionGeneration() || token !== getToken()) return false;
  clearBoundSession();
  return true;
}
export async function downloadDailyReportPdf(id: string, fileName: string) {
  const blob = await apiBlob(`/api/daily-reports/${id}/pdf`, {}, 'تعذر تنزيل التقرير. حاول مرة أخرى.');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
export async function downloadKpisExcel(from: string, to: string) {
  const query = new URLSearchParams({ from, to });
  const blob = await apiBlob(`/api/kpis.xlsx?${query}`, {}, 'تعذر تصدير المؤشرات. حاول مرة أخرى.');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `elhelb-kpis-${from}_${to}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
export const durationText = (seconds: number | null | undefined) => {
  if (seconds === null || seconds === undefined) return '—';
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return 'أقل من دقيقة';
  if (minutes < 60) return `${formatNumber(minutes)} دقيقة`;
  return `${formatNumber(Math.floor(minutes / 60))} س ${formatNumber(minutes % 60)} د`;
};
export const formatNumber = (value: number) => new Intl.NumberFormat('ar-EG').format(Math.round(value));
export function ago(ts: number | null, now = Date.now()) {
  if (!ts) return 'لم يظهر بعد';
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  if (seconds < 45) return 'الآن';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `منذ ${formatNumber(minutes)} دقيقة`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `منذ ${formatNumber(hours)} ساعة`;
  return `منذ ${formatNumber(Math.round(hours / 24))} يوم`;
}

/** Representatives belong in the mobile app; the manager dashboard must never impersonate them. */
export const isManager = (user: User | null | undefined) => user?.role === 'admin';
