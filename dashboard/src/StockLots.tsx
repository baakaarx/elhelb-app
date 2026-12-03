import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from './api';
import { normalizeDecimal } from './decimal';

/**
 * «رقم التشغيلة والصلاحية».
 *
 * The shelf can hold two deliveries of the same product that expire months apart, so the batch is
 * recorded against the delivery, and the alert list answers one question: what will expire, and when.
 * An expired lot is never written off here — an operator decides that with the stocktake form, which
 * keeps a reason next to the number.
 */
type Lot = {
  id: string; warehouseId: string; warehouseName: string; productName: string; unit: string; unitSize: string;
  batch: string; expiresOn: string | null; daysLeft: number | null; qty: number; receivedAt: number;
};
type Stock = { id: string; name: string; unit: string; unitSize: string; active: boolean; qty: number | null };
type Warehouse = { id: string; name: string; damaged?: boolean };

const qtyText = (value: number) => value.toLocaleString('ar-EG', { maximumFractionDigits: 3 });
const parseQty = (value: string) => { const normalized = normalizeDecimal(value); return /^\d+(\.\d+)?$/.test(normalized) ? Number(normalized) : NaN; };
/** «باقي ٥ أيام» reads better than a date the reader has to subtract from today. */
/** Arabic-Indic digits, like every other number on the page: «باقي ٧ يوم», not «باقي 7 يوم». */
const daysText = (days: number | null) => {
  if (days === null) return 'بدون صلاحية';
  const count = Math.abs(days).toLocaleString('ar-EG');
  return days < 0 ? `منتهية من ${count} يوم` : days === 0 ? 'تنتهي اليوم' : `باقي ${count} يوم`;
};

export default function StockLots() {
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [warehouseId, setWarehouseId] = useState('');
  const [stock, setStock] = useState<Stock[] | null>(null);
  const [loadingLots, setLoadingLots] = useState(false);
  /** The alert window. Sixty days is the office's own habit for ordering ahead of a season. */
  const [windowDays, setWindowDays] = useState(30);
  const [lots, setLots] = useState<Lot[] | null>(null);
  const [expired, setExpired] = useState<Lot[]>([]);
  const [soon, setSoon] = useState<Lot[]>([]);
  const [productId, setProductId] = useState('');
  const [batch, setBatch] = useState('');
  const [expiresOn, setExpiresOn] = useState('');
  const [qty, setQty] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const receiveId = useRef<string | null>(null);
  /**
   * Giving stock that predates the batches a name.
   *
   * The opening balance is entered before anyone records deliveries, so it has no batch — and a sale
   * that asks the batches to cover it is refused even when the shelf plainly holds the goods. This is
   * the form that says «these forty sacks came from that delivery».
   */
  const [assignBatch, setAssignBatch] = useState('');
  const [assignExpires, setAssignExpires] = useState('');
  const [assignQty, setAssignQty] = useState('');
  const assignId = useRef<string | null>(null);

  async function submitAssignment(event: React.FormEvent) {
    event.preventDefault();
    const value = parseQty(assignQty);
    if (!chosen || !assignBatch.trim() || !Number.isFinite(value) || value <= 0) return;
    setBusy(true); setError(''); setMessage('');
    const id = assignId.current ?? crypto.randomUUID();
    assignId.current = id;
    try {
      const result = await post<{ duplicate: boolean; lots: Array<{ id: string; batch: string; qty: number }> }>('/api/stock/lots/assign', {
        id, warehouseId, productId, batch: assignBatch.trim(), expiresOn: assignExpires || null, qty: value,
      });
      setMessage(result.duplicate
        ? 'الإسناد ده كان مسجل قبل كده؛ ما اتغيرش تاني.'
        : `اتسمّى ${qtyText(value)} ${chosen.unit} باسم التشغيلة ${assignBatch.trim()}. الرصيد نفسه ما اتغيّرش.`);
      assignId.current = null;
      setAssignBatch(''); setAssignExpires(''); setAssignQty('');
      await loadWarehouse();
    } catch (e) { setError(e instanceof Error ? e.message : 'تعذر إسناد التشغيلة.'); }
    finally { setBusy(false); }
  }
  // Two independent loads (alerts, and this warehouse's lots). Sharing one ticket counter made each
  // cancel the other, and the lot table stayed empty until something happened to re-run it.
  const alertsRequest = useRef(0);
  const warehouseRequest = useRef(0);
  const warehouseListRequest = useRef(0);

  /**
   * Alerts only. This must not touch the warehouse table: it is re-run after every delivery, and
   * clearing `stock` here hid the form and the table until the picker happened to change.
   *
   * The alert list is scoped to the chosen warehouse. An office with dozens of shelves cannot act on
   * a list of five hundred lots across all of them; it needs the ones on the shelf in front of it.
   */
  const loadAlerts = useCallback(async (dedicated?: string) => {
    const scope = dedicated ?? warehouseId;
    if (!scope) return;
    const ticket = ++alertsRequest.current;
    try {
      const alerts = await api<{ expired: Lot[]; soon: Lot[] }>(`/api/stock/expiring?days=${windowDays}&warehouseId=${encodeURIComponent(scope)}`);
      if (ticket !== alertsRequest.current) return;
      setExpired(alerts.expired); setSoon(alerts.soon);
      setError('');
    } catch (e) { if (ticket === alertsRequest.current) setError(e instanceof Error ? e.message : 'تعذر تحميل الصلاحيات.'); }
  }, [warehouseId, windowDays]);

  /** The warehouse list is stable; load it once and pick a shelf the first time. */
  const loadWarehouses = useCallback(async () => {
    const ticket = ++warehouseListRequest.current;
    try {
      const list = await api<{ warehouses: Warehouse[] }>('/api/warehouse/warehouses');
      if (ticket !== warehouseListRequest.current) return;
      setWarehouses(list.warehouses);
      // Choose a first warehouse once. Re-asserting it on every refresh re-ran the lot load and
      // blanked the table the reader was looking at.
      setWarehouseId(current => current || list.warehouses.find(w => !w.damaged)?.id || '');
    } catch (e) { if (ticket === warehouseListRequest.current) setError(e instanceof Error ? e.message : 'تعذر تحميل المخازن.'); }
  }, []);
  useEffect(() => { void loadWarehouses(); }, [loadWarehouses]);
  useEffect(() => { void loadAlerts(); }, [loadAlerts]);

  const loadWarehouse = useCallback(async () => {
    if (!warehouseId) return;
    const ticket = ++warehouseRequest.current;
    // Keep the last good table on screen while refreshing; only the first load shows a placeholder.
    setLoadingLots(true);
    try {
      const [stockResult, lotResult] = await Promise.all([
        api<{ stock: Stock[] }>(`/api/warehouse/stock?warehouseId=${encodeURIComponent(warehouseId)}`),
        api<{ lots: Lot[] }>(`/api/stock/lots?warehouseId=${encodeURIComponent(warehouseId)}`),
      ]);
      if (ticket !== warehouseRequest.current) return;
      setStock(stockResult.stock); setLots(lotResult.lots); setLoadingLots(false);
    } catch (e) {
      if (ticket !== warehouseRequest.current) return;
      // A failed refresh keeps whatever was already on screen; a failed first load shows the error
      // rather than a table of invented zeroes.
      setStock(current => current ?? []); setLots(current => current ?? []); setLoadingLots(false);
      setError(e instanceof Error ? e.message : 'تعذر تحميل تشغيلات المخزن.');
    }
  }, [warehouseId]);
  useEffect(() => { void loadWarehouse(); }, [loadWarehouse]);

  const current = warehouses.find(w => w.id === warehouseId);
  const known = (stock ?? []).filter(item => item.qty !== null && item.active);
  const chosen = known.find(item => item.id === productId);
  const value = parseQty(qty);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!chosen || !Number.isFinite(value) || value <= 0 || !batch.trim()) return;
    setBusy(true); setError(''); setMessage('');
    const id = receiveId.current ?? crypto.randomUUID();
    receiveId.current = id;
    try {
      const result = await post<{ duplicate: boolean; lot: Lot }>('/api/stock/lots', {
        id, warehouseId, productId, batch: batch.trim(), expiresOn: expiresOn || null, qty: value,
      });
      setMessage(result.duplicate
        ? 'الاستلام ده كان مسجل قبل كده؛ الرصيد ما اتغيّرش تاني.'
        : `اتسجلت تشغيلة ${result.lot.batch}: ${qtyText(result.lot.qty)} ${chosen.unit}${result.lot.expiresOn ? ` · تنتهي ${result.lot.expiresOn}` : ' · بدون صلاحية'}.`);
      receiveId.current = null;
      setBatch(''); setExpiresOn(''); setQty(''); setProductId('');
      // Pass the shelf explicitly: the state setter above has not re-rendered yet, so the
      // closure's `warehouseId` can still be the previous or an empty one.
      await Promise.all([loadWarehouse(), loadAlerts(warehouseId)]);
    } catch (e) { setError(e instanceof Error ? e.message : 'تعذر تسجيل الاستلام.'); }
    finally { setBusy(false); }
  }

  return <section className="panel" aria-label="التشغيلات والصلاحية">
    <h3>رقم التشغيلة والصلاحية</h3>
    <p className="muted small">التشغيلة بتتسجل وقت الاستلام، والبيع بيخصم من الأقرب انتهاءً أولًا. الصنف اللي مش متسجل له تشغيلة بيفضل يبيع عادي.</p>
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p className="ok-text" role="status">{message}</p>}

    <section className="panel" aria-label="صلاحيات قريبة أو منتهية">
      <h4>صلاحيات محتاجة قرار</h4>
      <label className="field inline"><span>مدى التنبيه</span>
        <select value={windowDays} onChange={e => setWindowDays(Number(e.target.value))}>
          <option value={30}>٣٠ يوم</option>
          <option value={60}>٦٠ يوم</option>
          <option value={90}>٩٠ يوم</option>
        </select>
      </label>
      {expired.length === 0 && soon.length === 0
        ? <p className="muted">مفيش صلاحية منتهية ولا قريبة خلال {windowDays.toLocaleString('ar-EG')} يوم.</p>
        : <ul className="stack-list">
          {[...expired, ...soon].map(lot => <li key={lot.id}>
            <strong className={lot.daysLeft !== null && lot.daysLeft < 0 ? 'error' : undefined}>{daysText(lot.daysLeft)}</strong>
            {' · '}{lot.productName} · تشغيلة {lot.batch} · متبقي {qtyText(lot.qty)} {lot.unit} · {lot.warehouseName}
            {lot.expiresOn ? ` · ${lot.expiresOn}` : ''}
          </li>)}
        </ul>}
    </section>

    <label className="field inline"><span>المخزن</span>
      <select value={warehouseId} onChange={e => { setWarehouseId(e.target.value); setProductId(''); }}>
        <option value="">اختار مخزن</option>
        {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}{w.damaged ? ' · تالف غير قابل للبيع' : ''}</option>)}
      </select>
    </label>
    {current?.damaged && <p className="notice">مخزن التالف لا يستقبل تشغيلات؛ بيتغذى من مرتجعات الفواتير.</p>}
    {warehouseId && stock === null && loadingLots && <p>جارٍ تحميل الأرصدة…</p>}

    {warehouseId && stock !== null && !current?.damaged && <>
      <form className="work-form" role="form" onSubmit={submit} aria-label="استلام تشغيلة">
        <h4>استلام بتشغيلة</h4>
        <label className="field inline"><span>الصنف</span>
          <select required value={productId} onChange={e => setProductId(e.target.value)}>
            <option value="">اختار الصنف</option>
            {known.map(item => <option key={item.id} value={item.id}>{item.name} · الرصيد {qtyText(item.qty!)} {item.unit}</option>)}
          </select>
        </label>
        <label className="field inline"><span>رقم التشغيلة</span>
          <input required maxLength={80} value={batch} onChange={e => setBatch(e.target.value)} placeholder="مثال: B-2026-14" />
        </label>
        <label className="field inline"><span>تاريخ الصلاحية (اختياري)</span>
          <input type="date" value={expiresOn} onChange={e => setExpiresOn(e.target.value)} />
        </label>
        <label className="field inline"><span>الكمية المستلمة</span>
          <input required inputMode="decimal" value={qty} onChange={e => setQty(e.target.value)} placeholder="مثال: 24" />
        </label>
        <button className="btn primary sm" disabled={busy || !chosen || !batch.trim() || !qty}>{busy ? 'جارٍ الحفظ…' : 'تسجيل الاستلام'}</button>
        <p className="muted small">بدون تاريخ صلاحية مسموح: مش كل شحنة عليها تاريخ. التسجيل بيزوّد رصيد المخزن بنفس الكمية.</p>
      </form>

      <h4>إسناد تشغيلة لرصيد قائم</h4>
      <p className="muted small">
        لو الرصيد اللي في الرف اتسجل قبل ما نبدأ نسجّل التشغيلات، مالوش اسم — وأي بيع بيطلب من التشغيلات تغطيته بيترفض.
        هنا بتقول الرصيد ده جه من أنهي شحنة. <strong>البضاعة ما بتتحركش</strong>؛ الورق بس هو اللي بيلحق.
      </p>
      <form className="form row" onSubmit={submitAssignment}>
        <label className="field inline"><span>الكمية اللي عايز تسمّيها</span>
          <input inputMode="decimal" value={assignQty} onChange={e => setAssignQty(e.target.value)} placeholder="مثال: 40" />
        </label>
        <label className="field inline"><span>رقم التشغيلة</span>
          <input maxLength={120} value={assignBatch} onChange={e => setAssignBatch(e.target.value)} placeholder="رقم الشحنة على الكرتونة" />
        </label>
        <label className="field inline"><span>تاريخ الصلاحية (اختياري)</span>
          <input type="date" value={assignExpires} onChange={e => setAssignExpires(e.target.value)} />
        </label>
        <button className="btn sm" disabled={busy || !chosen || !assignBatch.trim() || !assignQty}>
          {busy ? 'جارٍ الإسناد…' : 'إسناد'}
        </button>
      </form>

      <h4>تشغيلات المخزن</h4>
      {lots === null ? <p>جارٍ تحميل التشغيلات…</p> : lots.length === 0
        ? <p className="muted">مفيش تشغيلات مسجلة في المخزن ده.</p>
        : <div className="kpi-table-wrap"><table className="kpi-table">
          <thead><tr><th>الصنف</th><th>التشغيلة</th><th>الصلاحية</th><th>المتبقي</th></tr></thead>
          <tbody>{lots.map(lot => <tr key={lot.id}>
            <td>{lot.productName} · {lot.unit} {lot.unitSize}</td>
            <td>{lot.batch}</td>
            <td>{lot.expiresOn ? `${lot.expiresOn} · ${daysText(lot.daysLeft)}` : 'بدون صلاحية'}</td>
            <td>{qtyText(lot.qty)} {lot.unit}</td>
          </tr>)}</tbody>
        </table></div>}
    </>}
  </section>;
}
