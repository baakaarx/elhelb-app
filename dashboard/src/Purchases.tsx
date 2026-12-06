import { useCallback, useEffect, useRef, useState } from 'react';
import { api, post } from './api';
import { dateTimeText } from './dates';
import { normalizeDecimal } from './decimal';

/**
 * «المشتريات» و«الربح».
 *
 * Every other screen in the office answers «what did we sell». This one answers the two questions
 * that make the difference between a ledger and a business: what the goods cost, and what is left
 * after paying for them.
 *
 * Two deliberate choices are visible on the screen:
 *   - the running average is shown *next to* the price of the last purchase, because they are
 *     different numbers and an owner who buys a cheap delivery expects the shelf to get cheaper —
 *     it does, but only by the weight of what was already there;
 *   - the profit figure is never shown without the share of the period it covers. «ربح ٤٠٠٠» means
 *     nothing if it describes a tenth of the month's sales. When nothing is priced the screen says
 *     so instead of printing a 100% margin.
 */
type Purchase = {
  id: string; supplier: string; supplierInvoice: string; unitCost: number; qty: number; total: number; paid: number;
  note: string; createdAt: number; warehouseId: string; warehouseName: string; productId: string; productName: string;
  unit: string; unitSize: string; actorName: string;
  /* A delivery the office voided: still listed, because the record has to show what was undone. */
  cancelled: boolean;
};
type Supplier = {
  supplier: string; total: number; paid: number; owed: number; receipts: number;
  lastPaidAt: number | null; credited: number; unpricedReturns: number;
};
type ProfitRow = {
  productId: string; productName: string; unit: string; unitSize: string; qty: number; revenue: number;
  cost: number | null; grossProfit: number; unpricedRevenue: number;
};
type Profit = {
  from: string; to: string; revenue: number; cost: number; grossProfit: number;
  pricedRevenue: number; unpricedRevenue: number; pricedShare: number | null; products: ProfitRow[];
  expenses: number; netProfit: number; expensesByCategory: Array<{ category: string; total: number }>;
  /* Goods that left the shelf without a sale: write-offs, stocktake shortfalls, damaged returns. */
  losses: number; lossesBySource: Array<{ source: 'stocktake' | 'manual' | 'supplier_return' | 'damaged'; total: number; count: number }>;
  /** Movements in the period with no cost behind them, so «losses» describes only part of it. */
  unpricedLossMovements: number;
};
type Expense = { id: string; category: string; amount: number; note: string; spentOn: string; method: string | null; actorName: string; createdAt: number };

/** The categories the server accepts, named as the office names them. */
const EXPENSE_CATEGORIES: Array<[string, string]> = [
  ['rent', 'إيجار'], ['wages', 'أجور ومرتبات'], ['transport', 'نقل ومواصلات'],
  ['utilities', 'كهرباء ومياه'], ['maintenance', 'صيانة'], ['other', 'أخرى'],
];
const categoryLabel = (value: string) => EXPENSE_CATEGORIES.find(([id]) => id === value)?.[1] ?? value;
// Why the goods left the shelf. The server sends the code; the screen owes the owner a word he uses.
const LOSS_LABELS: Record<string, string> = {
  manual: 'صرف يدوي (تلف أو ضياع)',
  stocktake: 'عجز جرد',
  damaged: 'بضاعة رجعت تالفة',
  supplier_return: 'مرتجع مورد',
};
type Stock = { id: string; name: string; unit: string; unitSize: string; active: boolean; qty: number | null };
type Warehouse = { id: string; name: string; damaged?: boolean };

const money = (value: number) => `${value.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج.م`;
const qtyText = (value: number) => value.toLocaleString('ar-EG', { maximumFractionDigits: 3 });
const parseNumber = (value: string) => { const normalized = normalizeDecimal(value); return /^\d+(\.\d+)?$/.test(normalized) ? Number(normalized) : NaN; };
const today = () => new Date().toISOString().slice(0, 10);
const monthStart = () => { const now = new Date(); return `${now.toISOString().slice(0, 7)}-01`; };

export default function Purchases({ timezone }: { timezone?: string }) {
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [warehouseId, setWarehouseId] = useState('');
  const [stock, setStock] = useState<Stock[] | null>(null);
  const [purchases, setPurchases] = useState<Purchase[] | null>(null);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [productId, setProductId] = useState('');
  const [supplier, setSupplier] = useState('');
  const [supplierInvoice, setSupplierInvoice] = useState('');
  const [unitCost, setUnitCost] = useState('');
  const [qty, setQty] = useState('');
  const [paid, setPaid] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [profit, setProfit] = useState<Profit | null>(null);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [expenseCategory, setExpenseCategory] = useState('rent');
  const [expenseAmount, setExpenseAmount] = useState('');
  const [expenseDate, setExpenseDate] = useState(today());
  const [expenseNote, setExpenseNote] = useState('');
  const [paySupplier, setPaySupplier] = useState('');
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState<'cash' | 'transfer' | 'cheque'>('cash');
  const [payNote, setPayNote] = useState('');
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [profitError, setProfitError] = useState('');
  // The request id of the purchase being saved. Held across a failed send so a retry after a lost
  // response is the *same* purchase, not a second one — the rule the whole system lives by.
  const requestId = useRef('');
  const paymentId = useRef('');
  const expenseId = useRef('');

  const loadWarehouses = useCallback(async () => {
    const result = await api<{ warehouses: Warehouse[] }>('/api/warehouse/warehouses');
    setWarehouses(result.warehouses);
    setWarehouseId(current => current || result.warehouses.find(w => !w.damaged)?.id || '');
  }, []);
  useEffect(() => { void loadWarehouses().catch(e => setError((e as Error).message)); }, [loadWarehouses]);

  useEffect(() => {
    if (!warehouseId) { setStock([]); return; }
    let active = true;
    void api<{ stock: Stock[] }>(`/api/warehouse/stock?warehouseId=${encodeURIComponent(warehouseId)}`)
      .then(result => { if (active) setStock(result.stock.filter(item => item.qty !== null)); })
      .catch(e => { if (active) { setStock([]); setError((e as Error).message); } });
    return () => { active = false; };
  }, [warehouseId]);

  const loadList = useCallback(async () => {
    try {
      const [list, balances] = await Promise.all([
        api<{ purchases: Purchase[] }>('/api/stock/purchases?limit=100'),
        api<{ suppliers: Supplier[] }>('/api/stock/suppliers'),
      ]);
      setPurchases(list.purchases);
      setSuppliers(balances.suppliers);
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void loadList(); }, [loadList]);

  const loadProfit = useCallback(async () => {
    setProfitError('');
    try {
      setProfit(await api<Profit>(`/api/sales/profit?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`));
    } catch (e) { setProfit(null); setProfitError((e as Error).message); }
  }, [from, to]);
  useEffect(() => { void loadProfit(); }, [loadProfit]);

  const selected = stock?.find(item => item.id === productId) ?? null;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setError(''); setMessage('');
    const cost = parseNumber(unitCost), amount = parseNumber(qty), paidNow = paid.trim() ? parseNumber(paid) : 0;
    if (!productId || !supplier.trim()) { setError('اختار الصنف واكتب اسم المورد.'); return; }
    if (!Number.isFinite(cost) || !Number.isFinite(amount) || amount <= 0) { setError('اكتب سعر الوحدة والكمية بشكل صحيح.'); return; }
    if (!Number.isFinite(paidNow) || paidNow < 0) { setError('المدفوع لازم يكون رقمًا صفرًا أو أكتر.'); return; }
    if (paidNow > cost * amount) { setError('المدفوع أكبر من قيمة المشترى.'); return; }
    setBusy(true);
    // One id per attempt sequence: kept if the send failed, cleared once the server confirmed.
    requestId.current ||= crypto.randomUUID();
    try {
      const body: Record<string, unknown> = {
        id: requestId.current, warehouseId, productId, supplier: supplier.trim(),
        supplierInvoice: supplierInvoice.trim(), unitCost: cost, qty: amount, paid: paidNow, note: note.trim(),
      };
      if (selected) body.productSnapshot = { name: selected.name, unit: selected.unit, unitSize: selected.unitSize, active: selected.active };
      const result = await post<{ ok: boolean; duplicate: boolean; averageUnitCost: number | null }>('/api/stock/purchases', body);
      requestId.current = '';
      setUnitCost(''); setQty(''); setPaid(''); setNote(''); setSupplierInvoice('');
      setMessage(result.duplicate
        ? 'المشترى ده كان اتسجل بالفعل؛ ما اتسجلش مرتين.'
        : `اتسجل المشترى. متوسط تكلفة الوحدة على الرف بقى ${result.averageUnitCost === null ? '—' : money(result.averageUnitCost)}.`);
      await loadList();
      await loadProfit();
      if (warehouseId) {
        const refreshed = await api<{ stock: Stock[] }>(`/api/warehouse/stock?warehouseId=${encodeURIComponent(warehouseId)}`);
        setStock(refreshed.stock.filter(item => item.qty !== null));
      }
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  /**
   * Paying a supplier later, against the whole account.
   *
   * A month of deliveries is settled with one cheque; the balance is computed by the server from the
   * purchases and every payment, so this screen never has to decide which invoice a payment belongs
   * to — and cannot get that allocation wrong.
   */
  async function paySupplierNow(event: React.FormEvent) {
    event.preventDefault();
    setError(''); setMessage('');
    const amount = parseNumber(payAmount);
    const row = suppliers.find(x => x.supplier === paySupplier);
    if (!row || !Number.isFinite(amount) || amount <= 0) { setError('اختار المورد واكتب مبلغًا صحيحًا.'); return; }
    if (amount > row.owed) { setError(`المبلغ أكبر من المتبقي (${money(row.owed)}).`); return; }
    setBusy(true);
    paymentId.current ||= crypto.randomUUID();
    try {
      const result = await post<{ ok: boolean; duplicate: boolean; owed: number }>('/api/stock/supplier-payments', {
        id: paymentId.current, supplier: paySupplier, amount, method: payMethod, note: payNote.trim(),
      });
      paymentId.current = '';
      setPayAmount(''); setPayNote('');
      setMessage(result.duplicate ? 'الدفعة دي كانت اتسجلت بالفعل.' : `اتسجلت الدفعة. المتبقي للمورد ${money(result.owed)}.`);
      await loadList();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  const loadExpenses = useCallback(async () => {
    try {
      const result = await api<{ expenses: Expense[] }>(`/api/stock/expenses?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
      setExpenses(result.expenses);
    } catch (e) { setError((e as Error).message); }
  }, [from, to]);
  useEffect(() => { void loadExpenses(); }, [loadExpenses]);

  async function addExpense(event: React.FormEvent) {
    event.preventDefault();
    setError(''); setMessage('');
    const amount = parseNumber(expenseAmount);
    if (!Number.isFinite(amount) || amount <= 0) { setError('اكتب مبلغًا صحيحًا للمصروف.'); return; }
    setBusy(true);
    expenseId.current ||= crypto.randomUUID();
    try {
      const result = await post<{ ok: boolean; duplicate: boolean }>('/api/stock/expenses', {
        id: expenseId.current, category: expenseCategory, amount, spentOn: expenseDate, note: expenseNote.trim(),
      });
      expenseId.current = '';
      setExpenseAmount(''); setExpenseNote('');
      setMessage(result.duplicate ? 'المصروف ده كان اتسجل بالفعل.' : 'اتسجل المصروف.');
      await loadExpenses();
      await loadProfit();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  async function cancel(id: string) {
    const reason = window.prompt('سبب إلغاء المشترى (هيتسجل في الأثر):');
    if (!reason || reason.trim().length < 3) { setError('الإلغاء محتاج سببًا مكتوبًا.'); return; }
    setBusy(true); setError(''); setMessage('');
    try {
      await post(`/api/stock/purchases/${encodeURIComponent(id)}/cancel`, { reason: reason.trim() });
      setMessage('اتلغى المشترى واتشالت الكمية من المخزن.');
      await loadList(); await loadProfit();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <section className="page" aria-label="المشتريات والربح">
      <h2>المشتريات والربح</h2>
      <p className="muted small">
        المشترى هو الطرف اللي كان ناقص: بيسجّل تكلفة البضاعة اللي داخلة المخزن، وبكده يصير للفاتورة تكلفة معروفة
        وربح حقيقي. الفاتورة بتاخد تكلفة اللحظة اللي اتسجلت فيها، فمشروع شراء جديد مش هيغيّر ربح شهر قديم.
      </p>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="notice" role="status">{message}</p>}

      <form className="panel" onSubmit={save}>
        <h3>تسجيل مشترى</h3>
        <div className="work-form">
          <label className="field"><span>المخزن</span>
            <select value={warehouseId} onChange={e => { setWarehouseId(e.target.value); setProductId(''); }}>
              <option value="">اختار المخزن</option>
              {warehouses.filter(w => !w.damaged).map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          </label>
          <label className="field"><span>الصنف</span>
            <select value={productId} onChange={e => setProductId(e.target.value)}>
              <option value="">اختار الصنف</option>
              {(stock ?? []).map(item => (
                <option key={item.id} value={item.id}>{item.name} · {item.unit} {item.unitSize}</option>
              ))}
            </select>
          </label>
          <label className="field"><span>المورد</span>
            <input value={supplier} onChange={e => setSupplier(e.target.value)} maxLength={200} required placeholder="اسم المورد" />
          </label>
          <label className="field"><span>فاتورة المورد (اختياري)</span>
            <input value={supplierInvoice} onChange={e => setSupplierInvoice(e.target.value)} maxLength={80} placeholder="رقم الفاتورة كما هو مكتوب" />
          </label>
          <label className="field"><span>سعر الوحدة (ج.م)</span>
            <input value={unitCost} onChange={e => setUnitCost(e.target.value)} inputMode="decimal" required placeholder={`سعر ${selected?.unit ?? 'الوحدة'} الواحدة`} />
          </label>
          <label className="field"><span>الكمية ({selected?.unit ?? 'وحدة'})</span>
            <input value={qty} onChange={e => setQty(e.target.value)} inputMode="decimal" required placeholder="الكمية الداخلة" />
          </label>
          <label className="field"><span>مدفوع الآن (ج.م)</span>
            <input value={paid} onChange={e => setPaid(e.target.value)} inputMode="decimal" placeholder="اتركه فاضي لو لم يُدفع شيء" />
          </label>
          <label className="field"><span>ملاحظة</span>
            <input value={note} onChange={e => setNote(e.target.value)} maxLength={500} placeholder="اختياري" />
          </label>
        </div>
        {selected && <p className="muted small">
          الرصيد الحالي في {warehouses.find(w => w.id === warehouseId)?.name}: {qtyText(selected.qty ?? 0)} {selected.unit}.
          {' '}سعر الوحدة هنا هو نفس الوحدة اللي السعر بيتباع بيها — مش سعر العبوة كلها.
        </p>}
        <button className="btn primary" disabled={busy || !productId || !warehouseId}>{busy ? 'جارٍ التسجيل…' : 'تسجيل المشترى'}</button>
        <p className="muted small">
          المشترى بيزوّد الرصيد ويحدّث متوسط التكلفة. لو الجملة اتلغي، الكمية بتتشال من المخزن —
          والنظام بيرفض الإلغاء لو الكمية نفسها اتباعت.
        </p>
      </form>

      <div className="panel">
        <h3>مستحقات الموردين</h3>
        {suppliers.length === 0 ? <p className="muted">مفيش مشتريات مسجلة لسه.</p> : (
          <div className="kpi-table-wrap">
            <table className="kpi-table">
              <thead><tr><th>المورد</th><th>إجمالي المشتريات</th><th>المدفوع</th><th>مرتجعات</th><th>المتبقي عليه</th><th>عدد الفواتير</th><th>آخر دفعة</th></tr></thead>
              <tbody>{suppliers.map(row => (
                <tr key={row.supplier}>
                  <td>{row.supplier}</td>
                  <td>{money(row.total)}</td>
                  <td>{money(row.paid)}</td>
                  <td>{row.credited > 0 ? money(row.credited) : <span className="muted">—</span>}</td>
                  <td>{row.owed > 0 ? money(row.owed) : row.owed === 0 ? 'مسدد' : `دفعة زيادة ${money(-row.owed)}`}</td>
                  <td>{row.receipts}</td>
                  <td>{row.lastPaidAt ? dateTimeText(row.lastPaidAt, timezone) : <span className="muted">—</span>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        <p className="muted small">المتبقي = قيمة المشتريات ناقص اللي اتدفع عليها في الفاتورة أو بعدها، ناقص قيمة البضاعة اللي رجعت للمورد بتكلفتها. الأرقام دي عن اللي اشتريته، مش عن كل تاريخ المورد معاك.</p>
        {suppliers.some(x => x.unpricedReturns > 0) && (
          <p className="notice">
            فيه مرتجعات لموردين أصنافها ما اتسجلش لها سعر شراء، فمش متنزّلة من المتبقي.
            المتبقي الظاهر أعلى من الحقيقة بالكمية دي — سجّل مشتريات الأصناف دي عشان الرقم يظبط.
          </p>
        )}
        {suppliers.length > 0 && (
          <form className="work-form" onSubmit={paySupplierNow} style={{ marginTop: 12 }}>
            <label className="field"><span>المورد</span>
              <select value={paySupplier} onChange={e => { setPaySupplier(e.target.value); setPayAmount(''); }}>
                <option value="">اختار المورد</option>
                {suppliers.filter(x => x.owed > 0).map(x => (
                  <option key={x.supplier} value={x.supplier}>{x.supplier} · متبقي {money(x.owed)}</option>
                ))}
              </select>
            </label>
            <label className="field"><span>المبلغ (ج.م)</span>
              <input value={payAmount} onChange={e => setPayAmount(e.target.value)} inputMode="decimal" placeholder="المبلغ المدفوع" />
            </label>
            <label className="field"><span>طريقة الدفع</span>
              <select value={payMethod} onChange={e => setPayMethod(e.target.value as typeof payMethod)}>
                <option value="cash">نقدي</option>
                <option value="transfer">تحويل</option>
                <option value="cheque">شيك</option>
              </select>
            </label>
            <label className="field"><span>ملاحظة</span>
              <input value={payNote} onChange={e => setPayNote(e.target.value)} maxLength={500} placeholder="اختياري" />
            </label>
            <button className="btn primary" disabled={busy || !paySupplier || !payAmount}>تسجيل دفعة للمورد</button>
          </form>
        )}
        {suppliers.some(x => x.owed > 0) && <p className="muted small">الدفعة بتتسجل على حساب المورد كله، مش على فاتورة بعينها — الباقي بيتحسب من المشتريات ناقص كل الدفعات.</p>}
      </div>

      <div className="panel">
        <h3>الربح</h3>
        <div className="filters">
          <label className="field"><span>من</span><input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
          <label className="field"><span>إلى</span><input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
          <button className="btn ghost sm" disabled={busy} onClick={() => void loadProfit()}>تحديث</button>
        </div>
        {profitError && <p className="error" role="alert">{profitError}</p>}
        {profit && (
          <>
            <div className="work-form profit-summary">
              <div><span className="muted small">البيع</span><p><strong>{money(profit.revenue)}</strong></p></div>
              <div><span className="muted small">تكلفة البضاعة المتباعة</span><p><strong>{money(profit.cost)}</strong></p></div>
              <div><span className="muted small">الربح الإجمالي</span><p><strong>{money(profit.grossProfit)}</strong></p></div>
              <div><span className="muted small">تكلفة الفاقد</span><p><strong>{money(profit.losses)}</strong></p></div>
              <div><span className="muted small">مصروفات الفترة</span><p><strong>{money(profit.expenses)}</strong></p></div>
              <div><span className="muted small">صافي الربح</span><p><strong className={profit.netProfit < 0 ? 'error' : ''}>{money(profit.netProfit)}</strong></p></div>
            </div>
            <p className="muted small">
              الربح الإجمالي = البيع ناقص تكلفة البضاعة. صافي الربح = الربح الإجمالي ناقص تكلفة الفاقد ناقص المصروفات (إيجار، أجور، نقل، فواتير).
              الفاقد هو البضاعة اللي خرجت من الرف بلا بيع: صرف يدوي، عجز جرد، أو بضاعة رجعت من عميل تالفة. مرتجع المورد مش منه — ده رصيد ليك مش خسارة.
              الاتنين رقمين مختلفين، والثاني هو اللي بيقول الشهر كسب ولا خسر.
            </p>
            {/* The honesty line: a margin that covers part of the month must say so. */}
            {profit.unpricedRevenue > 0 && (
              <p className="notice">
                من إجمالي {money(profit.revenue)} بيع، فيه {money(profit.unpricedRevenue)} من أصناف ما اتسجلش لها
                سعر شراء، فمش داخلة في الربح محسوبة كصفر تكلفة. سجّل مشترياتها عشان تبقى الأرقام كاملة.
              </p>
            )}
            {/* The same honesty for goods that left without a sale: silence would read as «cost nothing». */}
            {profit.unpricedLossMovements > 0 && (
              <p className="notice">
                فيه {profit.unpricedLossMovements} حركة صرف من غير سعر شراء مسجّل، فتكلفة الفاقد اللي فوق أقل من الحقيقة.
                سجّل مشترياتها عشان الخسارة تتحسب كاملة.
              </p>
            )}
            {profit.losses > 0 && (
              <div className="kpi-table-wrap">
                <table className="kpi-table">
                  <thead><tr><th>سبب الفاقد</th><th>حركات</th><th>التكلفة</th></tr></thead>
                  <tbody>{profit.lossesBySource.map(row => (
                    <tr key={row.source}>
                      <td>{LOSS_LABELS[row.source] ?? row.source}</td>
                      <td>{row.count}</td>
                      <td>{money(row.total)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            )}
            {profit.revenue === 0 ? <p className="muted">مفيش مبيعات مؤكدة في الفترة.</p> : (
              <p className="muted small">
                الربح محسوب على {profit.pricedShare === null ? '0' : Math.round(profit.pricedShare * 100)}% من قيمة الفترة.
              </p>
            )}
            {profit.products.length > 0 && (
              <div className="kpi-table-wrap">
                <table className="kpi-table">
                  <thead><tr><th>الصنف</th><th>الكمية</th><th>البيع</th><th>التكلفة</th><th>الربح</th></tr></thead>
                  <tbody>{profit.products.map(row => (
                    <tr key={row.productId}>
                      <td>{row.productName} <span className="muted small">{row.unit} {row.unitSize}</span></td>
                      <td>{qtyText(row.qty)}</td>
                      <td>{money(row.revenue)}</td>
                      <td>{row.cost === null ? <span className="muted">التكلفة غير مسجلة</span> : money(row.cost)}</td>
                      <td>{row.unpricedRevenue > 0 && row.cost === null
                        ? <span className="muted">—</span>
                        : money(row.grossProfit)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>

      <div className="panel">
        <h3>المصروفات</h3>
        <form className="work-form" onSubmit={addExpense}>
          <label className="field"><span>النوع</span>
            <select value={expenseCategory} onChange={e => setExpenseCategory(e.target.value)}>
              {EXPENSE_CATEGORIES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          <label className="field"><span>المبلغ (ج.م)</span>
            <input value={expenseAmount} onChange={e => setExpenseAmount(e.target.value)} inputMode="decimal" placeholder="المبلغ المصروف" />
          </label>
          <label className="field"><span>تاريخ الصرف</span>
            <input type="date" value={expenseDate} onChange={e => setExpenseDate(e.target.value)} />
          </label>
          <label className="field"><span>ملاحظة</span>
            <input value={expenseNote} onChange={e => setExpenseNote(e.target.value)} maxLength={500} placeholder="اختياري" />
          </label>
          <button className="btn primary" disabled={busy || !expenseAmount}>تسجيل المصروف</button>
        </form>
        <p className="muted small">
          المصروف بيتسجل على تاريخ الصرف اللي تكتبه، مش على تاريخ إدخاله — فاتورة كهرباء شهر فات بتتحسب على شهرها.
          والأرقام فوق بتقرأ الفترة المختارة في قسم الربح.
        </p>
        {expenses.length > 0 && (
          <div className="kpi-table-wrap">
            <table className="kpi-table">
              <thead><tr><th>التاريخ</th><th>النوع</th><th>المبلغ</th><th>ملاحظة</th><th>سجّله</th></tr></thead>
              <tbody>{expenses.map(row => (
                <tr key={row.id}>
                  <td>{row.spentOn}</td>
                  <td>{categoryLabel(row.category)}</td>
                  <td>{money(row.amount)}</td>
                  <td>{row.note || <span className="muted">—</span>}</td>
                  <td className="muted small">{row.actorName}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </div>

      <div className="panel">
        <h3>آخر المشتريات</h3>
        {purchases === null ? <p className="muted">جارٍ التحميل…</p> : purchases.length === 0 ? <p className="muted">مفيش مشتريات مسجلة.</p> : (
          <div className="kpi-table-wrap">
            <table className="kpi-table">
              <thead><tr><th>المورد</th><th>الصنف</th><th>الكمية</th><th>سعر الوحدة</th><th>الإجمالي</th><th>المدفوع</th><th>التاريخ</th><th></th></tr></thead>
              <tbody>{purchases.map(row => (
                <tr key={row.id} className={row.cancelled ? 'purchase-cancelled' : undefined}>
                  <td>{row.supplier}{row.supplierInvoice ? <span className="muted small"> · {row.supplierInvoice}</span> : null}</td>
                  <td>{row.productName} <span className="muted small">{row.unit} {row.unitSize}</span><br /><span className="muted small">{row.warehouseName}</span></td>
                  <td>{qtyText(row.qty)}</td>
                  <td>{money(row.unitCost)}</td>
                  <td>{money(row.total)}</td>
                  <td>{money(row.paid)}</td>
                  <td>{dateTimeText(row.createdAt, timezone)}<br /><span className="muted small">{row.actorName}</span></td>
                  <td>{row.cancelled
                    ? <span className="muted small">ملغي — الكمية رجعت من الرف والفلوس خرجت من الحساب</span>
                    : <button className="btn ghost sm" disabled={busy} onClick={() => void cancel(row.id)}>إلغاء</button>}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        <p className="muted small">آخر ١٠٠ مشترى. الإلغاء متاح طالما الكمية لسه في المخزن.</p>
      </div>
    </section>
  );
}
