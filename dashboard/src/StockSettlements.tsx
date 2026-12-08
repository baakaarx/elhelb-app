import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from './api';
import { dateTimeText } from './dates';
import { normalizeDecimal } from './decimal';

/**
 * «الجرد والتسويات ومرتجع المورد».
 *
 * Before this screen, correcting a shelf meant recording an ordinary movement with a note, so the
 * history could not say what the counter actually found — only what somebody decided to write. Here
 * the office enters the counted quantity and the server records both numbers: the book and the
 * shelf. The difference is the movement, and a count that matches changes nothing at all.
 *
 * Goods going back to a supplier are here, beside the stocktake, and the two are opposite
 * directions: a stocktake corrects what the book says about a shelf, a supplier return takes the
 * goods off the shelf and puts the supplier's name on the reason. They sat apart once, on the
 * purchases screen, and that screen was removed — leaving `POST /api/stock/supplier-returns`
 * reachable and unreachable at the same time, with this very comment still claiming the operation
 * belonged somewhere else. It lives beside the shelf it changes, because the person who discovers
 * a bad delivery is the person already looking at the stock.
 *
 * «مرتجع العميل» is the third direction and is not on this screen: it puts goods *back* and is
 * filed against the invoice, on `CustomerReturn`.
 */
type Stock = { id: string; name: string; unit: string; unitSize: string; active: boolean; qty: number | null };
type Count = {
  id: string; warehouseId: string; warehouseName: string; productName: string; unit: string; unitSize: string;
  countQty: number; bookQty: number; diffQty: number; reason: string; actorName: string; createdAt: number;
};
/** Goods going back to the supplier: off the shelf, on the supplier's account, with a name and a reason. */
type SupplierReturn = {
  id: string; warehouseId: string; warehouseName: string; productName: string; unit: string; unitSize: string;
  qty: number; supplier: string; reason: string; actorName: string; createdAt: number;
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
  const [returns, setReturns] = useState<SupplierReturn[]>([]);
  const [damagedReturns, setDamagedReturns] = useState<DamagedReturn[]>([]);
  const [countProduct, setCountProduct] = useState('');
  const [counted, setCounted] = useState('');
  const [countReason, setCountReason] = useState('');
  const [returnProduct, setReturnProduct] = useState('');
  const [returnQty, setReturnQty] = useState('');
  const [supplier, setSupplier] = useState('');
  const [returnReason, setReturnReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  // A request id per form, kept until a definite answer: a reload or a double click must be the
  // same operation, not two corrections of the same shelf.
  const countId = useRef<string | null>(null);
  const returnId = useRef<string | null>(null);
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
        api<{ counts: Count[]; returns: SupplierReturn[]; manualOut: ManualOut[]; damagedReturns: DamagedReturn[] }>(`/api/stock/settlements?warehouseId=${encodeURIComponent(warehouseId)}`),
      ]);
      if (ticket !== request.current) return;
      setStock(stockResult.stock);
      setCounts(log.counts);
      setReturns(log.returns ?? []);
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
  const chosenReturn = known.find(item => item.id === returnProduct);

  async function submitCount(event: React.FormEvent) {
    event.preventDefault();
    const value = parseQty(counted);
    if (!chosenCount || !Number.isFinite(value)) return;
    setBusy(true); setError(''); setMessage('');
    const id = countId.current ?? crypto.randomUUID();
    countId.current = id;
    try {
      const result = await post<{ duplicate: boolean; stocktake: { bookQty: number; countedQty: number; diffQty: number } }>('/api/stock/counts', {
        id, warehouseId, productId: countProduct, countedQty: value, reason: countReason.trim(),
      });
      const { bookQty, countedQty, diffQty } = result.stocktake;
      setMessage(result.duplicate
        ? `الجرد ده كان مسجل قبل كده: الدفتري ${qtyText(bookQty)} والفارق ${diffText(diffQty)}.`
        : diffQty === 0
          ? `الجرد مطابق للدفتري (${qtyText(countedQty)} ${chosenCount.unit}). مفيش حركة اتسجلت.`
          : `اتسجل الجرد: الدفتري ${qtyText(bookQty)} والفِعلي ${qtyText(countedQty)} — ${diffText(diffQty)} ${chosenCount.unit}.`);
      countId.current = null;
      setCounted(''); setCountReason(''); setCountProduct('');
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : 'تعذر تسجيل الجرد.'); }
    finally { setBusy(false); }
  }

  /*
   * Goods going back to the supplier.
   *
   * Not the same direction as a customer return: that one puts stock back on the shelf, this one
   * takes it off and puts the supplier's name on the reason. Both used to be called «مرتجع» on two
   * different screens, and the stock looked like it moved twice.
   */
  async function submitSupplierReturn(event: React.FormEvent) {
    event.preventDefault();
    const value = parseQty(returnQty);
    if (!chosenReturn || !Number.isFinite(value) || value <= 0) return;
    setBusy(true); setError(''); setMessage('');
    const id = returnId.current ?? crypto.randomUUID();
    returnId.current = id;
    try {
      const result = await post<{ duplicate: boolean; remainingQty: number }>('/api/stock/supplier-returns', {
        id, warehouseId, productId: returnProduct, qty: value, supplier: supplier.trim(), reason: returnReason.trim(),
      });
      setMessage(result.duplicate
        ? 'المرتجع ده كان مسجل قبل كده؛ الرصيد ما اتغيّرش تاني.'
        : `اتسجل مرتجع ${qtyText(value)} ${chosenReturn.unit} للمورد. المتبقي في المخزن ${qtyText(result.remainingQty)}.`);
      returnId.current = null;
      /*
       * Clear the form only once the server has accepted it.
       *
       * Clearing before the request looked tidier and was wrong: a refused return emptied the
       * supplier, the reason, the quantity and the product, so the person who had just been told
       * «الكمية أكبر من المتاح» had to retype four fields to act on that message. Also, because
       * `setBusy(true)` disables the submit button in the same render, clearing early left the
       * panel with an empty form and a button that could not be pressed until the response came.
       *
       * What the early clear was trying to fix — the red «الكمية أكبر من المتاح» sitting beside the
       * green success line — is fixed where it belongs, in the warning's own condition.
       */
      setReturnQty(''); setSupplier(''); setReturnReason(''); setReturnProduct('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تسجيل مرتجع المورد.');
    }
    finally { setBusy(false); }
  }

  /*
   * The name says «ومرتجع المورد» because the panel now holds that form.
   *
   * It was added here after the «المشتريات والربح» tab was removed, and the accessible name is what
   * a screen reader announces and what the browser test navigates by. A region whose name omits the
   * thing inside it is wrong for both readers at once.
   */
  return <section className="panel" aria-label="الجرد والتسويات ومرتجع المورد">
    <h3>الجرد والتسويات ومرتجع المورد</h3>
    <p className="muted small">الجرد بيسجّل الكمية الفعلية اللي عدّيتها جانب الكمية الدفترية، والفرق بس هو اللي بيتحرك. «إرجاع لمورد» بيسحب بضاعة من المخزن ويرجّعها للمورد — ده غير مرتجع العميل اللي بيرجّع بضاعة للمخزن.</p>
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p className="ok-text" role="status">{message}</p>}
    <label className="field inline"><span>المخزن</span>
      <select value={warehouseId} onChange={e => { setWarehouseId(e.target.value); setCountProduct(''); setReturnProduct(''); }}>
        <option value="">اختار مخزن</option>
        {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}{w.damaged ? ' · تالف غير قابل للبيع' : ''}</option>)}
      </select>
    </label>
    {current?.damaged && <p className="notice">مخزن التالف لا يُجرد ولا يُسوّى يدويًا؛ بيتغذى من مرتجعات الفواتير.</p>}
    {warehouseId && stock === null && <p>جارٍ تحميل الأرصدة…</p>}

    {warehouseId && stock !== null && !current?.damaged && <>
      <form className="work-form" role="form" onSubmit={submitCount} aria-label="جرد صنف">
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

      <form className="work-form" role="form" onSubmit={submitSupplierReturn} aria-label="مرتجع مورد">
        <h4>مرتجع مورد</h4>
        <label className="field inline"><span>الصنف</span>
          <select required value={returnProduct} onChange={e => setReturnProduct(e.target.value)}>
            <option value="">اختار الصنف</option>
            {known.map(item => <option key={item.id} value={item.id}>{item.name} · المتاح {qtyText(item.qty!)} {item.unit}</option>)}
          </select>
        </label>
        <label className="field inline"><span>المورد</span>
          <input required maxLength={200} value={supplier} onChange={e => setSupplier(e.target.value)} placeholder="اسم المورد" />
        </label>
        <label className="field inline"><span>كمية المرتجع</span>
          <input required inputMode="decimal" value={returnQty} onChange={e => setReturnQty(e.target.value)} placeholder="مثال: 2" />
        </label>
        <label className="field inline"><span>السبب</span>
          <input required minLength={3} maxLength={500} value={returnReason} onChange={e => setReturnReason(e.target.value)} placeholder="مثال: بضاعة معيبة" />
        </label>
        <button className="btn primary sm" disabled={busy || !chosenReturn || !returnQty || !supplier.trim()}>{busy ? 'جارٍ الحفظ…' : 'تسجيل المرتجع'}</button>
        {/*
          The warning is the form's own prediction, and predictions stop being useful the moment the
          server has answered. Both `!error` and `!message` are that rule: while an alert or a success
          line is on screen, this one keeps quiet.

          Without them the panel showed two red boxes for one problem — «الكمية المطلوبة أكبر من
          الرصيد المتاح» from the server, «الكمية أكبر من المتاح (٣ كيس)» from the form, the same
          fact twice in different words — and, on a submit the server happened to accept, the green
          «اتسجل مرتجع…» with the red warning still underneath it.

          The quantity is deliberately left in the box after a refusal: the person has just been told
          the number is too big and needs to see which number that was. `!busy` is not enough on its
          own for this — it goes false in the same commit that sets the error — so the real condition
          is «nobody has answered yet».
        */}
        {!error && !message && chosenReturn && Number.isFinite(parseQty(returnQty)) && parseQty(returnQty) > chosenReturn.qty! &&
          <p className="error" role="alert">الكمية أكبر من المتاح ({qtyText(chosenReturn.qty!)} {chosenReturn.unit}).</p>}
      </form>

      <h4>سجل التسويات</h4>
      {counts.length === 0 && manualOut.length === 0 && damagedReturns.length === 0 && returns.length === 0 ? <p className="muted">مفيش جرد ولا مرتجع ولا صرف يدوي في المخزن ده لسه.</p> : <ul className="stack-list">
        {counts.map(row => <li key={`count-${row.id}`}>
          <strong>جرد</strong> · {row.productName} · الدفتري {qtyText(row.bookQty)} · الفعلي {qtyText(row.countQty)} · {diffText(row.diffQty)} {row.unit} · {row.reason} · {row.actorName} · {dateTimeText(row.createdAt, timezone)}
        </li>)}
        {returns.map(row => <li key={`return-${row.id}`}>
          <strong>مرتجع مورد</strong> · {row.productName} · {qtyText(row.qty)} {row.unit} · {row.supplier} · {row.reason} · {row.actorName} · {dateTimeText(row.createdAt, timezone)}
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
