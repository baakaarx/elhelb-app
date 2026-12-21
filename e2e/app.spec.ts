import { test, expect } from '@playwright/test';
import { E2E_REPS } from './fixtures';
import { signInAsManager } from './helpers';

test.describe('المتابعة الحية والفريق', () => {
  test('the overview lists the real team created for the browser suite', async ({ page }) => {
    await signInAsManager(page);
    await expect(page.getByText('مهندسون بإشارة حديثة')).toBeVisible();
    await expect(page.getByText('إجمالي مسافة اليوم')).toBeVisible();
    // E2E setup leaves one engineer with a fresh point and two with stale points; all three
    // shifts are open, so the first card must not count yesterday's/old signals as current.
    const freshSignal = page.locator('.stat').filter({ hasText: 'مهندسون بإشارة حديثة' });
    await expect(freshSignal.locator('strong')).toHaveText('١');
    const openShifts = page.locator('.stat').filter({ hasText: 'أيام عمل مفتوحة' });
    await expect(openShifts.locator('strong')).toHaveText('٣');
    const rows = page.locator('.rep-list .rep');
    await expect(rows.first()).toBeVisible();
    expect(await rows.count()).toBeGreaterThanOrEqual(E2E_REPS.length);
  });

  test('selecting a representative shows their summary and route', async ({ page }) => {
    await signInAsManager(page);
    await page.locator('.rep-list .rep').first().click();
    await expect(page.locator('.selected-summary')).toBeVisible();
    await expect(page.locator('.selected-summary dd').first()).toBeVisible();
    await expect(page.getByText(/نقطة/).first()).toBeVisible();
  });

  test('the map renders without a JavaScript error', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await signInAsManager(page);
    await expect(page.locator('.leaflet-container')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('navigation switches between team, reports, and privacy pages', async ({ page }) => {
    await signInAsManager(page);
    await page.getByRole('button', { name: /فريق الميدان/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'فريق الميدان' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'الفريق' })).toBeVisible();
    await page.getByRole('button', { name: /الزيارات والطلبيات/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'الزيارات والطلبيات' })).toBeVisible();
    await page.getByRole('button', { name: /هويتي/ }).click();
    await expect(page.getByRole('heading', { name: 'الخصوصية والاحتفاظ' })).toBeVisible();
    await expect(page.getByText(/لا يبدأ التتبع إلا بعد موافقة/)).toBeVisible();
    await expect(page.getByText(/سجل تدقيق بلا حذف تلقائي/)).toBeVisible();
  });

  test('a manager creates an engineer account from the team page', async ({ page }) => {
    await signInAsManager(page);
    await page.getByRole('button', { name: /فريق الميدان/ }).click();

    const email = `new-rep-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.test`;
    await page.getByLabel('اسم المهندس').fill('مهندس حساب جديد');
    await page.getByLabel('البريد الإلكتروني').fill(email);
    await page.getByLabel('كلمة المرور الأولية').fill('NewRepPassword123!');
    await page.getByLabel('الهاتف').fill('01012345678');
    await page.getByRole('button', { name: 'إنشاء حساب المهندس' }).click();
    await expect(page.getByLabel('المنطقة')).toHaveAttribute('required', '');
    await expect(page.locator('.ok-text[role="status"]')).toHaveCount(0);
    await page.getByLabel('المنطقة').fill('الإسكندرية');
    await page.getByRole('button', { name: 'إنشاء حساب المهندس' }).click();

    await expect(page.locator('.ok-text[role="status"]')).toContainText(email);
    const listedReps = await page.evaluate(async () => {
      const token = window.localStorage.getItem('mandoub.token');
      const response = await fetch('/api/reps', { headers: token ? { 'X-Mandoub-Token': token } : {} });
      const body = await response.json() as { reps?: { email: string }[] };
      return { status: response.status, emails: (body.reps ?? []).map(rep => rep.email) };
    });
    expect(listedReps.status).toBe(200);
    expect(listedReps.emails).toContain(email);
    const engineer = page.locator('.rep-list li').filter({ hasText: 'مهندس حساب جديد' });
    await expect(engineer).toContainText('الإسكندرية');
    await engineer.getByRole('button', { name: 'تعديل المنطقة' }).click();
    await page.getByLabel('المنطقة الجديدة').fill('البحيرة');
    await page.getByRole('button', { name: 'حفظ المنطقة' }).click();
    await expect(engineer).toContainText('البحيرة');
  });

  test('the field alerts panel lists exceptions with a jump-to-rep action', async ({ page }) => {
    await signInAsManager(page);
    const panel = page.getByRole('region', { name: 'تنبيهات الميدان' });
    await expect(panel).toBeVisible();
    await expect(panel.locator('.alert').first()).toBeVisible();
    await expect(panel).toContainText(/زيارة مفتوحة|انقطاع/);
    const alert=panel.locator('.alert').filter({has:page.getByRole('button',{name:'فتح'})}).first();
    const name=(await alert.locator('strong').textContent())!.split(' · ').at(-1)!;
    await alert.getByRole('button', { name: 'فتح' }).click();
    const summary=page.getByRole('region',{name:'تفاصيل المهندس المحدد'});
    await expect(summary).toContainText(name);
    await expect(summary).toBeInViewport();
    await expect(summary).toBeFocused();
    // Opening the same alert twice should still bring the employee back into view.
    await alert.getByRole('button', { name: 'فتح' }).click();
    await expect(summary).toBeInViewport();
    await expect(summary).toBeFocused();
  });

  test('opening alerts on mobile shows the right engineer and the date of an older open visit', async ({ page }) => {
    await page.setViewportSize({width:390,height:844});
    await signInAsManager(page);
    const overview=await (await page.request.get('/api/overview')).json();
    const rep=overview.reps[0];
    const at=Date.now()-3*86400000;
    const day=new Intl.DateTimeFormat('en-CA',{timeZone:overview.timezone}).format(at);
    await page.route(`**/api/visits?date=${day}&repId=${rep.id}`,route=>route.fulfill({json:{visits:[{id:'old-visit',userId:rep.id,customerName:'عميل الزيارة القديمة',purpose:'visit',status:'open',checkedInAt:at,checkedOutAt:null,durationSeconds:null,recordedOffline:false,pendingResult:false,autoClosed:false}]}}));
    await page.route('**/api/alerts',route=>route.fulfill({json:{alerts:[
      {id:'test-long-visit',level:'warn',code:'long_open_visit',repId:rep.id,repName:rep.name,title:'زيارة مفتوحة منذ فترة طويلة',detail:'زيارة قديمة',at},
      {id:'test-missing-rep',level:'warn',code:'stale_gps',repId:'missing-rep',repName:'مهندس غير متاح',title:'تنبيه اختبار',detail:'تفاصيل',at:Date.now()},
    ],generatedAt:Date.now()}}));
    await page.getByRole('button',{name:'تحديث',exact:true}).click();
    const panel=page.getByRole('region',{name:'تنبيهات الميدان'});
    await panel.locator('.alert').filter({hasText:'زيارة قديمة'}).getByRole('button',{name:'فتح'}).click();
    const summary=page.getByRole('region',{name:'تفاصيل المهندس المحدد'});
    await expect(summary).toContainText(rep.name);
    await expect(summary).toBeFocused();
    await expect(summary).toBeInViewport();
    await expect(page.getByLabel('يوم المسار')).toHaveValue(day);
    await expect(summary).toContainText('عميل الزيارة القديمة');
    await expect(summary).toContainText('مفتوحة');
    await panel.locator('.alert').filter({hasText:'مهندس غير متاح'}).getByRole('button',{name:'فتح'}).click();
    await expect(panel.getByRole('alert')).toContainText('المهندس غير ظاهر في القائمة الحالية');
    await expect(summary).toContainText(rep.name);
  });

  test('opening an idle justification jumps to the right engineer and missing engineers show an explanation', async ({ page }) => {
    await signInAsManager(page);
    const overview=await (await page.request.get('/api/overview')).json();
    const rep=overview.reps[0];
    const at=Date.now()-86400000;
    const day=new Intl.DateTimeFormat('en-CA',{timeZone:overview.timezone}).format(at);
    const report=(id:string,userId:string,repName:string)=>({id,userId,repName,shiftId:null,lat:null,lng:null,accuracy:null,reason:'توقف للاختبار',durationMinutes:60,deviceId:'test',createdAt:at});
    await page.route('**/api/idle-reports?limit=20',route=>route.fulfill({json:{reports:[{...report('newer',rep.id,rep.name),reason:'تبرير أحدث',createdAt:Date.now()}, {...report('one',rep.id,rep.name),reason:'تبرير أقدم مختار'},report('two','missing-rep','مهندس غير متاح')]}}));
    await page.getByRole('button',{name:'تحديث',exact:true}).click();
    const panel=page.getByRole('region',{name:'تبريرات الوقوف'});
    await panel.locator('.alert').filter({hasText:'تبرير أقدم مختار'}).getByRole('button',{name:'فتح'}).click();
    const summary=page.getByRole('region',{name:'تفاصيل المهندس المحدد'});
    await expect(summary).toContainText(rep.name);
    await expect(summary).toContainText('تبرير أقدم مختار');
    await expect(summary).toBeFocused();
    await expect(summary).toBeInViewport();
    await expect(page.getByLabel('يوم المسار')).toHaveValue(day);
    await panel.locator('.alert').filter({hasText:'مهندس غير متاح'}).getByRole('button',{name:'فتح'}).click();
    await expect(panel.getByRole('alert')).toContainText('المهندس غير ظاهر في القائمة الحالية');
  });

  test('expanding alerts and idle justifications shows every item returned by the API', async ({ page }) => {
    await signInAsManager(page);
    const alerts = Array.from({ length: 12 }, (_, index) => ({
      id: `test-alert-${index}`, level: 'info', code: 'no_visits', title: `تنبيه اختبار ${index}`,
      detail: 'تفصيل اختبار', at: Date.now(),
    }));
    const justifications = Array.from({ length: 12 }, (_, index) => ({
      id: `test-idle-${index}`, userId: 'rep-test', repName: `مهندس اختبار ${index}`, shiftId: null,
      lat: null, lng: null, accuracy: null, reason: 'توقف موضح للاختبار', durationMinutes: 60,
      deviceId: 'test-device', createdAt: Date.now() - index,
    }));
    await page.route('**/api/alerts', route => route.fulfill({ json: { alerts, generatedAt: Date.now(), date: '2026-11-02' } }));
    await page.route('**/api/idle-reports?limit=20', route => route.fulfill({ json: { reports: justifications } }));
    await page.getByRole('button', { name: 'تحديث' }).click();

    const alertPanel = page.getByRole('region', { name: 'تنبيهات الميدان' });
    const alertRows = alertPanel.locator('.alert');
    await expect(alertRows).toHaveCount(12);
    await alertPanel.getByRole('button', { name: 'طي' }).click();
    await expect(alertRows).toHaveCount(2);
    await alertPanel.getByRole('button', { name: 'عرض الكل' }).click();
    await expect(alertRows).toHaveCount(12);

    const idlePanel = page.getByRole('region', { name: 'تبريرات الوقوف' });
    const idleRows = idlePanel.locator('.alert');
    await expect(idleRows).toHaveCount(3);
    await idlePanel.getByRole('button', { name: 'عرض الكل' }).click();
    await expect(idleRows).toHaveCount(12);
  });

  test('an expired manager session returns the dashboard to login', async ({ page }) => {
    await signInAsManager(page);
    await page.route('**/api/overview', route => route.fulfill({ status: 401, json: { error: 'انتهت الجلسة' } }));
    await page.getByRole('button', { name: 'تحديث' }).click();
    await expect(page.locator('.login-wrap')).toBeVisible();
  });

  test('an expired session during an Excel export returns the dashboard to login', async ({ page }) => {
    await signInAsManager(page);
    await page.getByRole('button', { name: /مؤشرات التأثير/ }).click();
    await expect(page.locator('.kpi-table')).toBeVisible();
    const exportButton = page.getByRole('button', { name: /تصدير Excel/ });
    await expect(exportButton).toBeEnabled();
    await page.route('**/api/kpis.xlsx*', route => route.fulfill({ status: 401, json: { error: 'انتهت الجلسة' } }));

    await exportButton.click();
    await expect(page.locator('.login-wrap')).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.localStorage.getItem('mandoub.token'))).toBeNull();
  });

  test('the route replay scrubs the day of the selected representative', async ({ page }) => {
    await signInAsManager(page);
    await page.locator('.rep-list .rep').first().click();
    await expect(page.locator('.selected-summary')).toBeVisible();
    const replay = page.locator('.replay');
    await expect(replay).toBeVisible();
    await replay.getByRole('button', { name: 'تشغيل المسار' }).click();
    await expect(replay.getByLabel('تقدم المسار')).toBeVisible();
    await replay.getByLabel('تقدم المسار').fill('500');
    await expect(replay.locator('.replay-time')).not.toHaveText('—');
  });

  test('changing the selected route day refits the map to the new route', async ({ page }) => {
    await signInAsManager(page);
    await page.locator('.rep-list .rep').first().click();
    await expect(page.locator('.replay')).toBeVisible();
    const otherRep = page.locator('.pin-rep:not(.is-selected)').first();
    await page.waitForTimeout(500);
    const routeMarker = await otherRep.boundingBox();
    expect(routeMarker).not.toBeNull();

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
    const [year, month, day] = today.split('-').map(Number);
    const yesterday = new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
    await page.getByLabel('يوم المسار').fill(yesterday);
    await expect(page.locator('.replay')).toHaveCount(0);
    await page.waitForTimeout(500);
    const newRouteMarker = await otherRep.boundingBox();
    expect(newRouteMarker).not.toBeNull();
    expect(Math.abs(newRouteMarker!.x - routeMarker!.x) + Math.abs(newRouteMarker!.y - routeMarker!.y)).toBeGreaterThan(1);
  });

  test('the performance page compares the team and exports an Excel workbook', async ({ page }) => {
    await signInAsManager(page);
    await page.getByRole('button', { name: /مؤشرات التأثير/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'مؤشرات التأثير' })).toBeVisible();
    await expect(page.locator('.kpi-table')).toBeVisible();
    await expect(page.locator('.kpi-table tbody tr').first()).toBeVisible();
    // Excel only: the CSV buttons were removed from the interface on request.
    await expect(page.getByRole('button', { name: /CSV/ })).toHaveCount(0);
    const exportButton = page.getByRole('button', { name: /تصدير Excel/ });
    await expect(exportButton).toBeEnabled();
    const download = page.waitForEvent('download');
    await exportButton.click();
    expect((await download).suggestedFilename()).toMatch(/\.xlsx$/);
  });

  test('the monthly register downloads an Excel workbook', async ({ page }) => {
    await signInAsManager(page);
    await page.getByRole('button', { name: 'السجل الشهري' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'السجل الشهري' })).toBeVisible();
    await expect(page.locator('.kpi-table')).toBeVisible();
    const exportButton = page.getByRole('button', { name: /تصدير الشهر \(Excel\)/ });
    await expect(exportButton).toBeEnabled();
    const download = page.waitForEvent('download');
    await exportButton.click();
    expect((await download).suggestedFilename()).toMatch(/^elhelb-monthly-\d{4}-\d{2}\.xlsx$/);
  });
});
