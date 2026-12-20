import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from './api';
import { dateTimeText } from './dates';
import { normalizeDecimal } from './decimal';

/**
 * «الجرد والتسويات».
 *
 * Before this screen, correcting a shelf meant recording an ordinary movement with a note, so the
 * history could not say what the counter actually found — only what somebody decided to write. Here
 * the office enters the counted quantity and the server records both numbers: the book and the
 * shelf. The difference is the movement, and a count that matches changes nothing at all.
 *
 * There is no supplier direction here. We manufacture what we sell, so there is no supplier to send
 * goods back to: the only return that exists is the customer's, and it puts goods *back* and is
 * filed against the invoice, on `CustomerReturn`. The supplier-return form that used to sit on this
 * panel asked for the name of a supplier nobody has and a quantity that was not tied to any
 * invoice, which is not what a sales team returns against.
 */
type Stock = { id: string; name: string; unit: string; unitSize: string; active: boolean; qty: number | null };
type Count = {
  id: string; warehouseId: string; warehouseName: string; productName: string; unit: string; unitSize: string;
  countQty: number; bookQty: number; diffQty: number; reason: string; actorName: string; createdAt: number;
};
/** Goods a customer sent back damaged: still counted, never sellable, explained by the invoice. */
type DamagedReturn = {
  correctionId: string; lineId: string; warehouseId: string; warehouseName: string | null;
  productName: string; unit: string; unitSize: string; qty: number; reason: string;
  actorName: string; createdAt: number;
};
type ManualOut = {
  id: string; warehouseId: string; warehouseName: string; productName: string; unit: string; unitSize: string;
  qty: number; reason: string; actorName: string; createdAt: number;
};
type Warehouse = { id: string; name: string; damaged?: boolean };

const qtyText = (value: number) => value.toLocaleString('ar-EG', { maximumFractionDigits: 3 });
const parseQty = (value: string) => { const normalized = normalizeDecimal(value); return /^\d+(\.\d+)?$/.test(normalized) ? Number(normalized) : NaN; };
/** A difference is a direction, not an absolute number: «ناقص ٢» and «زايد ٢» are different facts. */
const diffText = (value: number) => value === 0 ? 'مطابق' : value > 0 ? `زايد ${qtyText(value)}` : `ناقص ${qtyText(Math.abs(value))}`;

export default function StockSettlements({ timezone }: { timezone?: string }) {
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [warehouseId, setWarehouseId] = useState('');
  const [stock, setStock] = useState<Stock[] | null>(null);
  const [counts, setCounts] = useState<Count[]>([]);
  const [manualOut, setManualOut] = useState<ManualOut[]>([]);
  const [damagedReturns, setDamagedReturns] = useState<DamagedReturn[]>([]);
  const [countProduct, setCountProduct] = useState('');
  const [counted, setCounted] = useState('');
  const [countReason, setCountReason] = useState('');
  const [busy, setBusy] = useState(false);
  /*
   * The failure to *load* the panel is kept apart from the stocktake's own result.
   *
   * They were one pair once, and the panel draws it above the form — so a load failure read as if
   * the count the person had just submitted was refused. `error` belongs to the panel, and the
   * result lines below belong to the single form that produces them.
   */
  const [error, setError] = useState('');
  const [countError, setCountError] = useState('');
  const [countMessage, setCountMessage] = useState('');
  // A request id per form, kept until a definite answer: a reload or a double click must be the
  // same operation, not two corrections of the same shelf.
  const countId = useRef<string | null>(null);
  const request = useRef(0);

  const loadWarehouses = useCallback(async () => {
    try {
      const result = await api<{ warehouses: Warehouse[] }>('/api/warehouse/warehouses');
      setWarehouses(result.warehouses);
      setWarehouseId(current => current || result.warehouses.find(w => !w.damaged)?.id || '');
    } catch (e) { setError(e instanceof Error ? e.message : 'تعذر تحميل المخازن.'); }
  }, []);

  const load = useCallback(async () => {
    const ticket = ++request.current;
    setStock(null);
    try {
      const [stockResult, log] = await Promise.all([
        api<{ stock: Stock[] }>(`/api/warehouse/stock?warehouseId=${encodeURIComponent(warehouseId)}`),
        api<{ counts: Count[]; manualOut: ManualOut[]; damagedReturns: DamagedReturn[] }>(`/api/stock/settlements?warehouseId=${encodeURIComponent(warehouseId)}`),
      ]);
      if (ticket !== request.current) return;
      setStock(stockResult.stock);
      setCounts(log.counts);
      setManualOut(log.manualOut);
      setDamagedReturns(log.damagedReturns ?? []);
      setError('');
    } catch (e) {
      if (ticket !== request.current) return;
      setStock([]);
      setError(e instanceof Error ? e.message : 'تعذر تحميل أرصدة المخزن وتسوياته.');
    }
  }, [warehouseId]);

  useEffect(() => { void loadWarehouses(); }, [loadWarehouses]);
  useEffect(() => { if (warehouseId) void load(); }, [warehouseId, load]);

  const current = warehouses.find(w => w.id === warehouseId);
  const known = (stock ?? []).filter(item => item.qty !== null && item.active);
  const chosenCount = known.find(item => item.id === countProduct);

  async function submitCount(event: React.FormEvent) {
    event.preventDefault();
    const value = parseQty(counted);
    if (!chosenCount || !Number.isFinite(value)) return;
    setBusy(true); setCountError(''); setCountMessage('');
    const id = countId.current ?? crypto.randomUUID();
    countId.current = id;
    try {
      const result = await post<{ duplicate: boolean; stocktake: { bookQty: number; countedQty: number; diffQty: number } }>('/api/stock/counts', {
        id, warehouseId, productId: countProduct, countedQty: value, reason: countReason.trim(),
      });
      const { bookQty, countedQty, diffQty } = result.stocktake;
      setCountMessage(result.duplicate
        ? `الجرد ده كان مسجل قبل كده: الدفتري ${qtyText(bookQty)} والفارق ${diffText(diffQty)}.`
        : diffQty === 0
          ? `الجرد مطابق للدفتري (${qtyText(countedQty)} ${chosenCount.unit}). مفيش حركة اتسجلت.`
          : `اتسجل الجرد: الدفتري ${qtyText(bookQty)} والفِعلي ${qtyText(countedQty)} — ${diffText(diffQty)} ${chosenCount.unit}.`);
      countId.current = null;
      setCounted(''); setCountReason(''); setCountProduct('');
      await load();
    } catch (e) { setCountError(e instanceof Error ? e.message : 'تعذر تسجيل الجرد.'); }
    finally { setBusy(false); }
  }

  return <section className="panel" aria-label="الجرد والتسويات">
    <h3>الجرد والتسويات</h3>
    <p className="muted small">الجرد بيسجّل الكمية الفعلية اللي عدّيتها جانب الكمية الدفترية، والفرق بس هو اللي بيتحرك. المرتجع الوحيد في النظام هو مرتجع العميل، ومسجّل على الفاتورة في تاب «المبيعات».</p>
    {/* Only a failure to *load* belongs here: it is about the panel, not about either form. */}
    {error && <p className="error" role="alert">{error}</p>}
    <label className="field inline"><span>المخزن</span>
      <select value={warehouseId} onChange={e => { setWarehouseId(e.target.value); setCountProduct(''); }}>
        <option value="">اختار مخزن</option>
        {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}{w.damaged ? ' · تالف غير قابل للبيع' : ''}</option>)}
      </select>
    </label>
    {current?.damaged && <p className="notice">مخزن التالف لا يُجرد ولا يُسوّى يدويًا؛ بيتغذى من مرتجعات الفواتير.</p>}
    {warehouseId && stock === null && <p>جارٍ تحميل الأرصدة…</p>}

    {warehouseId && stock !== null && !current?.damaged && <>
      <form className="work-form" role="form" onSubmit={submitCount} aria-label="جرد صنف">
        {/* The stocktake's own outcome, in the stocktake's own form. */}
        {countError && <p className="error" role="alert">{countError}</p>}
        {countMessage && <p className="ok-text" role="status">{countMessage}</p>}
        <h4>جرد صنف</h4>
        <label className="field inline"><span>الصنف</span>
          <select required value={countProduct} onChange={e => { setCountProduct(e.target.value); setCounted(''); }}>
            <option value="">اختار الصنف</option>
            {known.map(item => <option key={item.id} value={item.id}>{item.name} · الدفتري {qtyText(item.qty!)} {item.unit}</option>)}
          </select>
        </label>
        <label className="field inline"><span>الكمية الفعلية المعدودة</span>
          <input required inputMode="decimal" value={counted} onChange={e => setCounted(e.target.value)} placeholder="مثال: 8.5" />
        </label>
        <label className="field inline"><span>سبب الجرد</span>
          <input required minLength={3} maxLength={500} value={countReason} onChange={e => setCountReason(e.target.value)} placeholder="مثال: تلف أثناء التخزين" />
        </label>
        <button className="btn primary sm" disabled={busy || !chosenCount || !counted}>{busy ? 'جارٍ الحفظ…' : 'تسجيل الجرد'}</button>
        {chosenCount && Number.isFinite(parseQty(counted)) && <p className="muted small">هيتسجل فرق {diffText(parseQty(counted) - chosenCount.qty!)} {chosenCount.unit} عن الدفتري.</p>}
      </form>

      <h4>سجل التسويات</h4>
      {counts.length === 0 && manualOut.length === 0 && damagedReturns.length === 0 ? <p className="muted">مفيش جرد ولا صرف يدوي في المخزن ده لسه.</p> : <ul className="stack-list">
        {counts.map(row => <li key={`count-${row.id}`}>
          <strong>جرد</strong> · {row.productName} · الدفتري {qtyText(row.bookQty)} · الفعلي {qtyText(row.countQty)} · {diffText(row.diffQty)} {row.unit} · {row.reason} · {row.actorName} · {dateTimeText(row.createdAt, timezone)}
        </li>)}
        {/* A sale is explained by its invoice and a stocktake by its count; this is the one way
            stock leaves a shelf with nothing else pointing at it. */}
        {damagedReturns.map(row => <li key={`damaged-${row.correctionId}-${row.lineId}`}>
          <strong>مرتجع عميل تالف</strong> · {row.productName} · {qtyText(row.qty)} {row.unit} {row.unitSize}
          {' '}· {row.reason} · {row.actorName} · {dateTimeText(row.createdAt, timezone)}
          {' '}<em className="muted">(اتسجل في {row.warehouseName ?? 'مخزن التالف'} — مش للبيع)</em>
        </li>)}
        {manualOut.map(row => <li key={`manual-${row.id}`}>
          <strong>صرف يدوي</strong> · {row.productName} · {qtyText(row.qty)} {row.unit} · {row.reason || 'من غير سبب مكتوب'} · {row.actorName} · {dateTimeText(row.createdAt, timezone)}
        </li>)}
      </ul>}
    </>}
  </section>;
}
