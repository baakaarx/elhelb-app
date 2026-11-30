import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { E2E_ADMIN, E2E_API, E2E_REP_PASSWORD } from './fixtures';

test('طلب متأخر لإيقاف وردية قديمة لا يوقف الوردية الجديدة', async ({ page, context }) => {
  await context.grantPermissions(['geolocation'], { origin: E2E_API });
  await context.setGeolocation({ latitude: 31.2, longitude: 29.9, accuracy: 8 });
  const adminLogin = await page.request.post(`${E2E_API}/api/auth/login`, { data: E2E_ADMIN });
  const admin = { Authorization: `Bearer ${(await adminLogin.json()).token}` };
  const email = `shift-delay-${randomUUID()}@example.test`;
  const rep = await page.request.post(`${E2E_API}/api/reps`, { headers: admin, data: { name: 'مهندس الوردية', email, password: E2E_REP_PASSWORD, region: 'الإسكندرية' } });
  expect(rep.status()).toBe(201);
  const repLogin = await page.request.post(`${E2E_API}/api/auth/login`, { data: { email, password: E2E_REP_PASSWORD } });
  const auth = { Authorization: `Bearer ${(await repLogin.json()).token}` };
  const body = { consentVersion: '1.0', deviceId: 'shift-delay-device', location: { lat: 31.2, lng: 29.9, accuracy: 8 } };
  const first = await page.request.post(`${E2E_API}/api/shifts/start`, { headers: auth, data: body });
  expect(first.ok()).toBeTruthy();
  const oldId = (await first.json()).shift.id;
  await page.setViewportSize({ width: 420, height: 850 });
  await page.goto(`${E2E_API}/app/`);
  await page.getByPlaceholder('rep@company.com').fill(email);
  await page.getByPlaceholder('••••••••').fill(E2E_REP_PASSWORD);
  await page.getByRole('button', { name: 'دخول', exact: true }).click();
  await expect(page.getByRole('button', { name: 'إيقاف التتبع وإنهاء الوردية' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('mandoub_active_shift'))).toBeTruthy();

  let release!: () => void, seen!: (id: string) => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const requestSeen = new Promise<string>(resolve => { seen = resolve; });
  await page.route('**/api/shifts/stop', async route => {
    seen(route.request().postDataJSON().shiftId);
    await held;
    await route.continue();
  });
  try {
    await page.getByRole('button', { name: 'إيقاف التتبع وإنهاء الوردية' }).click();
    expect(await requestSeen).toBe(oldId);
    const stop = await page.request.post(`${E2E_API}/api/shifts/stop`, { headers: auth, data: { shiftId: oldId } });
    expect(stop.ok()).toBeTruthy();
    const second = await page.request.post(`${E2E_API}/api/shifts/start`, { headers: auth, data: body });
    expect(second.ok()).toBeTruthy();
    const currentId = (await second.json()).shift.id;
    expect(currentId).not.toBe(oldId);
    release();
    await expect(page.getByText('الوردية اتغيرت؛ حدّث الشاشة وراجع الوردية الحالية قبل إيقافها.').first()).toBeVisible();
    const current = await page.request.get(`${E2E_API}/api/me/shift?snapshot=0`, { headers: auth });
    expect((await current.json()).shift.id).toBe(currentId);
    expect(await page.evaluate(() => sessionStorage.getItem('mandoub_active_shift'))).toBeTruthy();
    await page.unroute('**/api/shifts/stop');
    // Force the cached old shift to start first, before the new server state can arrive.
    let releaseReads!: () => void;
    const readsHeld = new Promise<void>(resolve => { releaseReads = resolve; });
    const holdRead = async (route: import('@playwright/test').Route) => { await readsHeld; await route.continue(); };
    await page.route('**/api/me/shift?*', holdRead);
    await page.route('**/api/me/summary', holdRead);
    try {
      await page.reload();
      await expect(page.getByText('الوردية شغالة', { exact: true })).toBeVisible();
      expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('mandoub_tracking_binding_v1') || 'null')?.shiftId)).toBe(oldId);
    } finally { releaseReads(); }
    await expect.poll(() => page.evaluate(() => {
      const binding = sessionStorage.getItem('mandoub_tracking_binding_v1');
      return binding ? JSON.parse(binding).shiftId : null;
    })).toBe(currentId);
    await page.getByRole('button', { name: 'إيقاف التتبع وإنهاء الوردية' }).click();
    await expect(page.getByRole('button', { name: 'بدء الوردية وتسجيل الموقع' })).toBeVisible();
    expect((await (await page.request.get(`${E2E_API}/api/me/shift?snapshot=0`, { headers: auth })).json()).shift).toBeNull();
    expect(await page.evaluate(() => sessionStorage.getItem('mandoub_active_shift'))).toBeNull();
  } finally { release(); }
});
