import { useEffect, useMemo, useRef, useState } from 'react';
import { api, del, ApiError } from './api';
import { durationText, formatNumber } from './session';
import { dateTimeText } from './dates';
import { visitPurposeLabels, type Rep, type Visit } from './types';
import ConfirmAction from './ConfirmAction';
import Orders from './Orders';
import SearchableList from './SearchableList';

export default function Reports({ reps, onReviewed, onInvoice, version = 0, ordersVersion = 0, openOrdersRequest = 0, sentOrders = 0, timezone }: { reps: Rep[]; onReviewed: () => void; onInvoice: (orderId:string)=>void; version?: number; ordersVersion?: number; openOrdersRequest?: number; sentOrders?: number; timezone?: string }) {
  const [tab, setTab] = useState<'visits' | 'orders'>(openOrdersRequest ? 'orders' : 'visits');
  useEffect(() => { if (openOrdersRequest) setTab('orders'); }, [openOrdersRequest]);
  const [visits, setVisits] = useState<Visit[]>([]);
  const [visitSearch, setVisitSearch] = useState('');
  const [visitStatus, setVisitStatus] = useState<'all' | 'open' | 'closed'>('all');
  const [repId, setRepId] = useState('all');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const revision = useRef<string | undefined>(undefined);
  const [changedNotice, setChangedNotice] = useState('');
  useEffect(() => {
    let cancelled = false;
    setLoading(true); setLoaded(false); setLoadError('');
    const params = new URLSearchParams();
    if (offset) { params.set('offset', String(offset)); if (revision.current !== undefined) params.set('revision', revision.current); }
    if (visitStatus !== 'all') params.set('status', visitStatus);
    if (repId !== 'all') params.set('repId', repId);
    const query = params.toString();
    api<{ visits: Visit[]; total?: number; revision?: string }>(`/api/visits${query ? `?${query}` : ''}`).then(res => { if (!cancelled) { setVisits(res.visits); setTotal(res.total ?? res.visits.length); revision.current = res.revision; setLoaded(true); setLoadError(''); } })
      .catch(e => { if (!cancelled) { if (e instanceof ApiError && e.code === 'VISITS_CHANGED' && offset) { revision.current = undefined; setChangedNotice('تغير سجل الزيارات؛ عُرضت الصفحة الأولى لتجنب فقد أو تكرار سجلات.'); setOffset(0); } else setLoadError(`تعذر تحميل الزيارات. ${e instanceof Error ? e.message : ''}`); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [version, reload, offset, visitStatus, repId]);
  const visibleVisits = useMemo(() => visits.filter(v => (visitStatus === 'all' || v.status === visitStatus) && (repId === 'all' || v.userId === repId)), [visits, visitStatus, repId]);
  async function remove(id: string) {
    try { await del(`/api/visits/${id}`); setVisits(list => list.filter(row => row.id !== id)); setError(''); onReviewed(); }
    catch (e) { setError(e instanceof Error ? e.message : 'تعذر حذف الزيارة.'); }
  }
  return <section className="page">
    <header className="page-head"><div><h2>الزيارات والطلبيات</h2><p className="muted">زيارات المهندسين والطلبيات المرسلة للمكتب.</p></div>
      {sentOrders > 0 && <span className="pill warn">{formatNumber(sentOrders)} طلبية مستنية فاتورة</span>}</header>
    <div className="tabs" role="tablist">
      <button role="tab" aria-selected={tab === 'visits'} className={tab === 'visits' ? 'tab active' : 'tab'} onClick={() => setTab('visits')}>الزيارات ({loaded ? formatNumber(total) : '—'})</button>
      <button role="tab" aria-selected={tab === 'orders'} className={tab === 'orders' ? 'tab active' : 'tab'} onClick={() => setTab('orders')}>الطلبيات{sentOrders > 0 ? ` (${formatNumber(sentOrders)} مستنية)` : ''}</button>
    </div>
    {tab === 'orders' ? <Orders timezone={timezone} version={ordersVersion} onInvoice={onInvoice} onCancelled={()=>onReviewed()} /> : <>
      <div className="filters">
        <label className="field inline"><span>الحالة</span><select value={visitStatus} onChange={e => { setOffset(0); setVisitStatus(e.target.value as typeof visitStatus); }}><option value="all">الكل</option><option value="open">مفتوحة</option><option value="closed">منتهية</option></select></label>
        <label className="field inline"><span>المهندس</span><select value={repId} onChange={e => { setOffset(0); setRepId(e.target.value); }}><option value="all">كل الفريق</option>{reps.map(rep => <option key={rep.id} value={rep.id}>{rep.name}</option>)}</select></label>
      </div>
      {changedNotice && <p className="muted" role="status">{changedNotice}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {loadError && <div><p className="error" role="alert">{loadError}</p><button className="btn ghost sm" onClick={() => setReload(value => value + 1)}>إعادة تحميل الزيارات</button></div>}
      {loading ? <p className="muted">جارٍ التحميل…</p> : !loaded ? null : (
        visibleVisits.length === 0 ? <p className="empty">لا توجد زيارات بهذه الفلاتر بعد.</p> : (
          <SearchableList label="الزيارات" query={visitSearch} onQueryChange={setVisitSearch} items={visibleVisits} scope="البحث في الصفحة المحمّلة فقط؛ استخدم أزرار الصفحات للوصول لباقي الزيارات." text={v=>[v.customerName,v.repName,v.phone,v.governorate,v.district,v.village,v.outcome,v.notes,v.id]}>{rows=><ul className="stack-list">
            {rows.map(visit => (
              <li key={visit.id} className="card report">
                <div className="report-head">
                  <span className="dot" style={{ background: visit.repColor }} aria-hidden="true" />
                  <div className="grow">
                    <h3>{visit.customerName} <span className="muted small">· {visit.repName}</span></h3>
                    <p className="muted small">
                      {visitPurposeLabels[visit.purpose]} · دخول {dateTimeText(visit.checkedInAt, timezone)}
                      {visit.checkedOutAt ? ` · خروج ${dateTimeText(visit.checkedOutAt, timezone)}` : ' · مفتوحة'}
                      {visit.durationSeconds !== null ? ` · ${durationText(visit.durationSeconds)}` : ''}
                      {visit.autoClosed ? ' · أُغلقت تلقائيًا' : ''}
                    </p>
                  </div>
                  <span className={visit.status === 'open' ? 'pill warn' : 'pill ok'}>{visit.status === 'open' ? 'مفتوحة' : 'منتهية'}</span>
                </div>
                <div className="visits">
                  <table>
                    <thead><tr><th>المحافظة</th><th>المركز</th><th>القرية</th><th>الهاتف</th><th>النتيجة</th><th>ملاحظات</th></tr></thead>
                    <tbody>
                      <tr>
                        <td>{visit.governorate || '—'}</td><td>{visit.district || '—'}</td><td>{visit.village || '—'}</td>
                        <td dir="ltr">{visit.phone || '—'}</td><td>{visit.outcome || '—'}</td><td>{visit.notes || '—'}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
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
                      ? `زيارة ${visit.customerName} لسه مفتوحة — حذفها يحرّر ${visit.repName} يسجّل الزيارة الجاية.`
                      : `هيُحذف تسجيل «${visit.customerName}» بدليل موقعه من السجل، مش هيتقفل بس.`}
                    onConfirm={() => remove(visit.id)} />
                </div>
              </li>
            ))}
          </ul>}</SearchableList>
        )
      )}
      {loaded && <div className="filters" aria-label="صفحات الزيارات">
        <button type="button" className="btn ghost sm" disabled={loading || offset === 0} onClick={() => setOffset(value => Math.max(0, value - 300))}>الصفحة السابقة</button>
        <span className="muted small">المعروض {formatNumber(visits.length)} من {formatNumber(total)} · بداية من {formatNumber(total ? offset + 1 : 0)}</span>
        <button type="button" className="btn ghost sm" disabled={loading || offset + visits.length >= total || visits.length === 0} onClick={() => setOffset(value => value + 300)}>الصفحة التالية</button>
      </div>}
    </>}
  </section>;
}
