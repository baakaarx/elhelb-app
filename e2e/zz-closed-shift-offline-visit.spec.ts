import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { E2E_ADMIN, E2E_API, E2E_DB_PATH, E2E_REP_PASSWORD } from './fixtures';

test('زيارة متأخرة من يوم عمل منتهي لا تمنع زيارة جديدة وتبقى نتيجتها قابلة للتسجيل', async ({ page, context }) => {
  await context.grantPermissions(['geolocation'], { origin: E2E_API });
  await context.setGeolocation({ latitude: 31.2, longitude: 29.9, accuracy: 8 });
  const adminLogin = await page.request.post(`${E2E_API}/api/auth/login`, { data: E2E_ADMIN });
  expect(adminLogin.ok()).toBeTruthy();
  const admin = { Authorization: `Bearer ${(await adminLogin.json()).token}` };
  const email = `old-shift-${randomUUID()}@example.test`, password = E2E_REP_PASSWORD;
  const createdRep = await page.request.post(`${E2E_API}/api/reps`, { headers: admin, data: { name: 'مهندس زيارة متأخرة', email, password, region: 'الإسكندرية' } });
  expect(createdRep.status()).toBe(201);
  const user = (await createdRep.json()).user;
  const customer = await page.request.post(`${E2E_API}/api/customers`, { headers: admin, data: { name: `عميل زيارة متأخرة ${randomUUID()}`, repId: user.id } });
  expect(customer.status()).toBe(201);
  const customerId = (await customer.json()).customer.id;
  const repLogin = await page.request.post(`${E2E_API}/api/auth/login`, { data: { email, password } });
  expect(repLogin.ok()).toBeTruthy();
  const auth = { Authorization: `Bearer ${(await repLogin.json()).token}` };
  const shiftData = { consentVersion: '1.0', deviceId: 'old-shift-phone', location: { lat: 31.2, lng: 29.9, accuracy: 8 } };
  const shift = await page.request.post(`${E2E_API}/api/shifts/start`, { headers: auth, data: shiftData });
  expect(shift.ok()).toBeTruthy();
  const shiftId = (await shift.json()).shift.id;
  const now = Date.now();
  const db = new DatabaseSync(E2E_DB_PATH);
  try { db.prepare('UPDATE shifts SET started_at=?,ended_at=? WHERE id=?').run(now - 4 * 86400000, now - 86400000, shiftId); }
  finally { db.close(); }
  const id = randomUUID();
  const old = await page.request.post(`${E2E_API}/api/visits/check-in`, { headers: auth, data: { id, customerId, purpose: 'visit', location: shiftData.location, recordedAt: now - 2 * 86400000 } });
  expect(old.status(), await old.text()).toBe(201);
  const saved = (await old.json()).visit;
  expect(saved.status).toBe('closed');
  expect(saved.pendingResult).toBe(true);
  expect(saved.checkedOutAt).toBeNull();
  const fresh = await page.request.post(`${E2E_API}/api/shifts/start`, { headers: auth, data: shiftData });
  expect(fresh.ok()).toBeTruthy();
  const liveId = randomUUID();
  const live = await page.request.post(`${E2E_API}/api/visits/check-in`, { headers: auth, data: { id: liveId, customerId, purpose: 'visit', location: shiftData.location } });
  expect(live.status(), await live.text()).toBe(201);
  await page.setViewportSize({ width: 420, height: 850 });
  await page.goto(`${E2E_API}/app/`);
  await page.evaluate(() => localStorage.setItem('mandoub_device_id', 'old-shift-phone'));
  await page.getByPlaceholder('rep@company.com').fill(email);
  await page.getByPlaceholder('••••••••').fill(password);
  await page.getByRole('button', { name: 'دخول', exact: true }).click();
  await page.getByRole('tab', { name: 'الزيارات' }).click();
  await page.getByRole('button', { name: 'سجّل نتيجة الزيارة' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('اتفقنا على توريد ٢٠ كرتونة الأسبوع القادم').fill('تمت متابعة العميل');
  await dialog.getByRole('button', { name: 'حفظ النتيجة', exact: true }).click();
  // The engineer feed deliberately excludes historical rows once their result is complete.
  await expect.poll(async () => {
    const response = await page.request.get(`${E2E_API}/api/visits?repId=${user.id}`, { headers: admin });
    return (await response.json()).visits.find((visit: { id: string }) => visit.id === id)?.outcome;
  }).toBe('تمت متابعة العميل');
  const listing = await page.request.get(`${E2E_API}/api/visits`, { headers: auth });
  expect((await listing.json()).visits.find((visit: { id: string }) => visit.id === liveId).status).toBe('open');
});
