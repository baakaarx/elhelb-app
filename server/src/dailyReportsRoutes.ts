import type { Express, Request, RequestHandler } from 'express';
import type { Store } from './db.js';
import type { Config } from './config.js';
import { dayBounds, localDate } from './geo.js';
import { newDailyReportSchema, dailyReportRow, listDailyReports, insertDailyReport, sameDailyReport, validateReportDate } from './dailyReports.js';
import { dailyReportPdf } from './dailyPdf.js';
import { z } from 'zod';

/**
 * «التقرير اليومي»: what a rep did today, in their own words, signed.
 *
 * Kept apart from the rest of the office API because the rules here are about a person's account of
 * their own day — who may write it, who may review it, and what a review does not change (the text).
 * The reviewed report notifies its author and refreshes the office screen; those two effects are
 * passed in, so this module holds no socket server and no dashboard cache.
 */
export type DailyReportDeps = {
  store: Store;
  config: Config;
  auth: RequestHandler;
  adminOnly: RequestHandler;
  repOnly: RequestHandler;
  notifyUser: (userId: string, title: string, body: string, data: Record<string, unknown>) => void;
  /** The office screen is open in a socket room; a new report appears there without a refresh. */
  emitToAdmins: (event: string, payload: unknown) => void;
  /** The dashboard caches a day's KPIs; anything that changes a day must clear it. */
  refreshCaches: () => void;
  /**
   * A failure caught inside a route, written to the incident log.
   *
   * The global error handler only sees what is thrown past the route; the PDF build catches its
   * own failure and answers 500, so without this the one failure an operator cannot reconstruct
   * from outside — a report that will not render for a particular visit — reached `journald` and
   * not the log they read. `finish` also sees the 500 but without the exception.
   */
  recordError: (req: Request, error: unknown, status: number) => void;
};

export function mountDailyReports(app: Express, deps: DailyReportDeps): void {
  const { store, config, adminOnly, auth, repOnly, notifyUser, recordError } = deps;
  const invalidateKpis = () => deps.refreshCaches();
  // A day that has not happened yet has nothing to report; asking for it is a typo, not an empty day.
  const DATE_FUTURE = { error: 'الفترة كلها بعد النهارده؛ مفيش بيانات تتقرأ منها. راجع السنة أو الشهر.', code: 'DATE_FUTURE' };
  const startsInFuture = (from: string | undefined, to?: string) => {
    const first = from ?? to;
    return !!first && first > localDate(config.timezone);
  };
  const broadcast = () => {};
  const io = { to: (_room: string) => ({ emit: (event: string, payload: unknown) => deps.emitToAdmins(event, payload) }) };

  /**
   * A report the office deleted must not be re-confirmed from a phone that still has it queued.
   * The check is the same one the ordinary report route uses, so it is imported rather than copied:
   * two guards that drift apart would let one kind of report slip back in.
   */
  const deletedReport = (action: 'report.delete' | 'daily_report.delete', id: string) => !!store.get(`
    SELECT 1 FROM report_deletion_guards WHERE action=? AND id_digest=report_id_digest(?)
    UNION ALL SELECT 1 FROM audit_log WHERE action IN ('report.delete','daily_report.delete') AND action=?
      AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.reportId') END=? LIMIT 1`, action, id, action, id);
  const deletedReportError = () => Object.assign(new Error('لا يمكن تأكيد التقرير: حُذف من سجل المكتب. البيانات ما زالت على الهاتف؛ راجع المكتب ولا تكررها.'),
    { statusCode: 409, code: 'REPORT_DELETED', reportGate: true });

  app.post('/api/daily-reports', repOnly, (req, res) => {
    const parsed = newDailyReportSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'راجع بيانات التقرير اليومي: الاسم والتاريخ وزيارة واحدة على الأقل والتوقيع مطلوبة.', issues: parsed.error.issues.map(x => ({ path: x.path, message: x.message })) }); return; }
    const data = parsed.data;
    let duplicate = false;
    try { store.transaction(() => {
      if (deletedReport('daily_report.delete', data.id)) throw deletedReportError();
      const existing = dailyReportRow(store, data.id);
      if (existing) {
        if (existing.userId !== res.locals.user.id || !sameDailyReport(existing, data))
          throw Object.assign(new Error('معرّف التقرير مستخدم لبيانات مختلفة.'), { statusCode: 409, code: 'DAILY_REPORT_ID_IN_USE', reportGate: true });
        duplicate = true; return;
      }
      // A retry only confirms the already stored report. Date limits still apply to every new insert.
      try { validateReportDate(data.reportDate, config.timezone, config.retentionDays); }
      catch (error) { throw Object.assign(error as Error, { statusCode: 422, reportGate: true }); }
      const sameDay = store.get('SELECT id FROM daily_reports WHERE user_id=? AND report_date=?', res.locals.user.id, data.reportDate);
      if (sameDay) throw Object.assign(new Error('سبق إرسال تقرير لهذا اليوم. لو محتاج تعديله، كلّم مدير المتابعة.'), { statusCode: 409, code: 'DAILY_REPORT_EXISTS', reportId: sameDay.id, reportGate: true });
      const shift = store.get('SELECT id FROM shifts WHERE user_id=? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', res.locals.user.id);
      insertDailyReport(store, res.locals.user.id, shift?.id || null, data, Date.now(), config.timezone);
      store.audit(res.locals.user.id, 'daily_report.create', { reportId: data.id, date: data.reportDate, visits: data.visits.length });
    }); } catch (error) {
      if ((error as any)?.reportGate) { const e = error as any; res.status(e.statusCode).json({ error: e.message, code: e.code, ...(e.reportId ? { reportId: e.reportId } : {}) }); return; }
      throw error;
    }
    const report = dailyReportRow(store, data.id)!;
    if (!duplicate) {
      io.to('admins').emit('daily-report', report);
      invalidateKpis(); broadcast();
    }
    res.status(duplicate ? 200 : 201).json({ report, duplicate });
  });
  app.get('/api/daily-reports', auth, (req, res) => {
    const isAdmin = res.locals.user.role === 'admin';
    const status = req.query.status === 'new' || req.query.status === 'reviewed' ? req.query.status : undefined;
    const repId = isAdmin && typeof req.query.repId === 'string' ? req.query.repId : undefined;
    const invalidDate = (value: unknown) => value !== undefined && !(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value));
    if (invalidDate(req.query.date) || invalidDate(req.query.from) || invalidDate(req.query.to)) { res.status(400).json({ error: 'التاريخ غير صحيح.' }); return; }
    const date = typeof req.query.date === 'string' ? req.query.date : undefined;
    const from = typeof req.query.from === 'string' ? req.query.from : undefined;
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;
    try {
      if (date) validateReportDate(date, config.timezone, 3650);
      for (const day of [from, to]) if (day) dayBounds(day, config.timezone);
    } catch { res.status(400).json({ error: 'التاريخ غير صحيح.' }); return; }
    if (from && to && to < from) { res.status(400).json({ error: 'تاريخ النهاية قبل البداية.' }); return; }
    if (startsInFuture(from ?? date, to)) { res.status(400).json(DATE_FUTURE); return; }
    res.json({ reports: listDailyReports(store, { userId: isAdmin ? undefined : res.locals.user.id, repId, status, date, from, to }) });
  });
  app.get('/api/daily-reports/:id', auth, (req, res) => {
    const report = dailyReportRow(store, String(req.params.id));
    if (!report) { res.status(404).json({ error: 'التقرير غير موجود.' }); return; }
    if (res.locals.user.role !== 'admin' && report.userId !== res.locals.user.id) { res.status(403).json({ error: 'يمكنك عرض تقاريرك فقط.' }); return; }
    res.json({ report });
  });
  app.patch('/api/daily-reports/:id', adminOnly, (req, res) => {
    const parsed = z.object({ status: z.literal('reviewed') }).strict().safeParse(req.body);
    const report = dailyReportRow(store, String(req.params.id));
    if (!parsed.success || !report) { res.status(400).json({ error: 'بيانات التحديث غير صحيحة.' }); return; }
    let changed = false;
    store.transaction(() => {
      changed = Number(store.run("UPDATE daily_reports SET status='reviewed', reviewed_at=? WHERE id=? AND status<>'reviewed'", Date.now(), report.id).changes) > 0;
      if (changed) store.audit(res.locals.user.id, 'daily_report.review', { reportId: report.id });
    });
    const saved = dailyReportRow(store, report.id);
    if (!saved) { res.status(404).json({ error: 'التقرير غير موجود.' }); return; }
    if (changed) {
      notifyUser(saved.userId, 'تمت مراجعة تقريرك اليومي', 'مدير المتابعة راجع تقرير اليوم. افتح التطبيق لمراجعة حالته.', { type: 'daily_report_reviewed', reportId: saved.id });
      io.to('admins').emit('daily-report', saved);
      invalidateKpis(); broadcast();
    }
    res.json({ report: saved });
  });
  app.get('/api/daily-reports/:id/pdf', auth, async (req, res) => {
    const report = dailyReportRow(store, String(req.params.id));
    if (!report) { res.status(404).json({ error: 'التقرير غير موجود.' }); return; }
    if (res.locals.user.role !== 'admin' && report.userId !== res.locals.user.id) { res.status(403).json({ error: 'يمكنك عرض تقاريرك فقط.' }); return; }
    try {
      const pdf = await dailyReportPdf(report, config.timezone);
      store.audit(res.locals.user.id, 'daily_report.pdf', { reportId: report.id });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="elhelb-daily-report-${report.reportDate}.pdf"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(pdf);
    } catch (e) {
      recordError(req, e, 500);
      console.error(e);
      res.status(500).json({ error: 'تعذر إنشاء ملف PDF.' });
      return;
    }
  });
  /**
   * Deleting a signed daily report also drops its visit rows (`daily_report_visits` cascades from
   * the report). This is the paper register, so the button exists for a duplicate day — a report
   * sent twice, or sent with yesterday's date — and nothing else.
   */
  app.delete('/api/daily-reports/:id', adminOnly, (req, res) => {
    const report = dailyReportRow(store, String(req.params.id));
    if (!report) { res.status(404).json({ error: 'التقرير غير موجود.' }); return; }
    let deleted = false;
    store.transaction(() => {
      const locked = dailyReportRow(store, report.id);
      if (!locked) return;
      store.run("INSERT OR IGNORE INTO report_deletion_guards(action,id_digest) VALUES ('daily_report.delete',report_id_digest(?))", locked.id);
      store.run('DELETE FROM daily_reports WHERE id=?', locked.id);
      store.audit(res.locals.user.id, 'daily_report.delete', { reportId: locked.id, repId: locked.userId, reportDate: locked.reportDate });
      deleted = true;
    });
    if (!deleted) { res.status(404).json({ error: 'التقرير غير موجود.' }); return; }
    invalidateKpis(); broadcast();
    res.json({ ok: true, report: { id: report.id, userId: report.userId, reportDate: report.reportDate } });
  });
}
