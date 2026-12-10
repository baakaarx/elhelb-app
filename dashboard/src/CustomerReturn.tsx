import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, post } from './api';
import { dateTimeText } from './dates';
import { formatNumber } from './session';
import type { Detail } from './SaleInvoice';

/**
 * «مرتجع عميل» — يبدأ من رقم الفاتورة.
 *
 * The person holding the returned goods has the paper invoice in his hand, so the number printed on
 * it is the only key he can give. Everything else — which lines, how many are still unreturned, what
 * the goods were sold for, which shelf they came off — the invoice already knows.
 *
 * Two rules the screen enforces by not offering the alternative:
 *   - a return is against one invoice, never a free-floating quantity;
 *   - what comes back is *sound* goods that go back on the shelf they left. Damaged goods are a
 *     write-off, not a return, and belong on the stocktake screen where the loss is counted.
 */
type Found = { saleId: string; invoiceNumber: number; customerName: string; warehouseName: string; total: number; original: number; paid: number; createdAt: number };

const cash = (value: number) => `${value.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج.م`;
const qty = (milli: number) => (milli / 1000).toLocaleString('ar-EG', { maximumFractionDigits: 3 });
/** Thousandths of a unit, as the server counts them. */
const parseQty = (text: string) => {
  const normalized = text.trim().replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace('٫', '.');
  return /^\d+(\.\d{1,3})?$/.test(normalized) ? Math.round(Number(normalized) * 1000) : NaN;
};

export default function CustomerReturn({ timezone, onDone }: { timezone?: string; onDone?: () => void }) {
  const [number, setNumber] = useState('');
  const [found, setFound] = useState<Found | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  /**
   * Each line comes back either sound or damaged, and the two are different facts.
   *
   * Sound goods go back on the shelf they left and are sellable the same afternoon. Damaged goods go
   * to the damaged warehouse, which is read-only: they are still counted, because the loss is real,
   * but nothing sells from there. One return can carry both, because one crate can.
   */
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [damaged, setDamaged] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  // One request id for the return being saved: a lost response retried is the same return.
  const requestId = useRef('');

  useEffect(() => { setFound(null); setDetail(null); setQuantities({}); setDamaged({}); setError(''); setMessage(''); }, [number]);

  async function find(event: FormEvent) {
    event.preventDefault();
    const trimmed = number.trim();
    if (!/^[0-9]{1,9}$/.test(trimmed)) { setError('اكتب رقم الفاتورة بالأرقام، زي ما هو مكتوب على الورقة.'); return; }
    setBusy(true); setError(''); setMessage('');
    try {
      const result = await api<{ invoice: Found }>(`/api/sales/invoice-by-number/${encodeURIComponent(trimmed)}`);
      // The correction screen works in sale ids, so the number has to become one before anything
      // can be returned; getting the detail is what proves the invoice is reachable.
      const full = await api<Detail>(`/api/sales/corrections/sale/${encodeURIComponent(result.invoice.saleId)}`);
      setFound(result.invoice);
      setDetail(full);
      setQuantities({});
    } catch (e) { setFound(null); setDetail(null); setError(e instanceof Error ? e.message : 'تعذر البحث عن الفاتورة.'); }
    finally { setBusy(false); }
  }

  const lines = detail?.lines ?? [];
  /** What is left to come back: sold, minus what was already corrected, minus what already returned. */
  /*
 * `qty`, `corrected` and `returned` all arrive in thousandths of a unit already; `correctedAmount` is
 * piasters. Multiplying by 1000 again is what printed «١٠٠ عبوة» for a sale of ten.
 */
const open = (line: Detail['lines'][number]) => line.qty - Math.max(line.corrected, line.returned);

  const chosen = lines
    .map(line => ({
      line,
      goodMilli: parseQty(quantities[line.id] ?? ''),
      damagedMilli: parseQty(damaged[line.id] ?? ''),
    }))
    .map(row => ({
      ...row,
      goodMilli: Number.isFinite(row.goodMilli) ? row.goodMilli : 0,
      damagedMilli: Number.isFinite(row.damagedMilli) ? row.damagedMilli : 0,
      milli: (Number.isFinite(row.goodMilli) ? row.goodMilli : 0) + (Number.isFinite(row.damagedMilli) ? row.damagedMilli : 0),
    }))
    .filter(row => row.milli > 0);

  // The invoice is reduced by both directions; only the destination of the goods differs.
  const preview = chosen.reduce((sum, row) => sum + Math.round(row.line.price * 100 * row.milli / 1000), 0);
  const soundTotal = chosen.reduce((sum, row) => sum + row.goodMilli, 0);
  const damagedTotal = chosen.reduce((sum, row) => sum + row.damagedMilli, 0);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!detail || !found) return;
    setError(''); setMessage('');
    if (!chosen.length) { setError('اكتب كمية مرتجعة في صنف واحد على الأقل.'); return; }
    for (const row of chosen) {
      if (row.milli > open(row.line)) {
        setError(`كمية ${row.line.name} أكبر من المتبقي من الفاتورة (${qty(open(row.line))} ${row.line.unit}).`);
        return;
      }
    }
    if (reason.trim().length < 5) { setError('اكتب سبب المرتجع (٥ حروف على الأقل) — ده اللي هيظهر في سجل الفاتورة.'); return; }
    setBusy(true);
    requestId.current ||= crypto.randomUUID();
    try {
      await post(`/api/sales/corrections/sale/${encodeURIComponent(found.saleId)}`, {
        id: requestId.current,
        reason: reason.trim(),
        balancePiasters: detail.balancePiasters,
        revision: detail.revision,
        lines: chosen.map(row => ({
          lineId: row.line.id,
          correctedMilli: row.milli,
          returnedMilli: row.milli,
          // `returned` is what the server calls «the goods came back». Where they landed — the
          // invoice's own warehouse or the damaged one — is `damagedMilli` on top of it.
          stockKind: 'returned',
          ...(row.damagedMilli > 0 ? { damagedMilli: row.damagedMilli } : {}),
        })),
        cash: null,
      });
      requestId.current = '';
      const parts = [`اتسجل المرتجع على الفاتورة رقم ${formatNumber(found.invoiceNumber)}: ${cash(preview / 100)} اتخصمت من الفاتورة.`];
      if (soundTotal > 0) parts.push(`${qty(soundTotal)} رجعت لمخزن ${found.warehouseName}.`);
      if (damagedTotal > 0) parts.push(`${qty(damagedTotal)} تالف اتسجل في مخزن التالف (مش للبيع).`);
      setMessage(parts.join(' '));
      setReason(''); setQuantities({}); setDamaged({});
      // Reload the invoice so the remaining quantities and the new total are what is on screen.
      const fresh = await api<Detail>(`/api/sales/corrections/sale/${encodeURIComponent(found.saleId)}`);
      setDetail(fresh);
      onDone?.();
    } catch (e) { setError(e instanceof Error ? e.message : 'تعذر تسجيل المرتجع.'); }
    finally { setBusy(false); }
  }

  return <section className="panel" aria-label="مرتجع عميل">
    <h3>مرتجع عميل</h3>
    <p className="muted small">
      اكتب رقم الفاتورة اللي على الورقة. البضاعة السليمة بترجع لمخزن الفاتورة نفسها،
      وقيمة المرتجع بتتخصم من الفاتورة ومن الربح تلقائيًا.
    </p>
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p className="ok-text" role="status">{message}</p>}

    <form className="filters" onSubmit={find} role="search">
      <label className="field inline"><span>رقم الفاتورة</span>
        <input inputMode="numeric" maxLength={9} value={number} onChange={e => setNumber(e.target.value)} placeholder="مثال: 12" />
      </label>
      <button className="btn primary sm" disabled={busy || !number.trim()}>{busy ? 'جارٍ البحث…' : 'ابحث عن الفاتورة'}</button>
    </form>

    {found && detail && <>
      <div className="panel">
        <p><strong>فاتورة رقم {formatNumber(found.invoiceNumber)}</strong> · {found.customerName} · مخزن {found.warehouseName}</p>
        <p className="muted small">{dateTimeText(found.createdAt, timezone)}
          {' '}· القيمة الحالية {cash(found.total)}
          {found.original > found.total && ` (كانت ${cash(found.original)} قبل المرتجعات)`}
        </p>
      </div>

      <form className="stack" onSubmit={submit}>
        <h4>الأصناف الراجعة</h4>
        {lines.length === 0 && <p className="muted">الفاتورة دي مالهاش أصناف مسجلة.</p>}
        {lines.map(line => <div className="panel" key={line.id}>
          <strong>{line.name} · {line.unit} {line.unitSize}</strong>
          <p className="muted small">
            المتبقي ليه مرتجع <strong>{qty(open(line))} {line.unit}</strong>
            {' '}· سعر الوحدة {cash(line.price)}
            {(line.returned > 0 || line.corrected > 0) &&
              <span className="muted"> · رجع قبل كده {qty(line.returned)} {line.unit}</span>}
          </p>
          {/* A line that came back whole has nothing left. Offering two empty boxes invites a
              number the server will refuse, and the refusal reads as a bug in the screen. */}
          {open(line) === 0
            ? <p className="notice">الصنف ده رجع كله — مفيش باقي يترجّع.</p>
            : <div className="work-form">
              <label className="field inline"><span>سليم — يرجع للمخزن</span>
                <input inputMode="decimal" value={quantities[line.id] ?? ''} onChange={e => setQuantities(old => ({ ...old, [line.id]: e.target.value }))} placeholder="0" />
              </label>
              <label className="field inline"><span>تالف — يتسجل في مخزن التالف</span>
                <input inputMode="decimal" value={damaged[line.id] ?? ''} onChange={e => setDamaged(old => ({ ...old, [line.id]: e.target.value }))} placeholder="0" />
              </label>
            </div>}
          {(() => {
            const good = parseQty(quantities[line.id] ?? '');
            const bad = parseQty(damaged[line.id] ?? '');
            const total = (Number.isFinite(good) ? good : 0) + (Number.isFinite(bad) ? bad : 0);
            if (total > open(line)) return <p className="error" role="alert">المجموع {qty(total)} أكبر من المتبقي ({qty(open(line))}).</p>;
            return total > 0 ? <p className="muted small">هيتخصم {cash(line.price * total / 1000)} من الفاتورة.</p> : null;
          })()}
        </div>)}

        <label className="field"><span>سبب المرتجع</span>
          <input maxLength={500} value={reason} onChange={e => setReason(e.target.value)} placeholder="مثال: بضاعة زايدة عن طلب العميل" />
        </label>

        <p className="notice">
          بيتخصم من الفاتورة: <strong>{cash(preview / 100)}</strong>
          {soundTotal > 0 && <> — السليم ({qty(soundTotal)}) يرجع لمخزن <strong>{found.warehouseName}</strong></>}
          {damagedTotal > 0 && <> — التالف ({qty(damagedTotal)}) لمخزن التالف، مش للبيع</>}
          .
        </p>
        <button className="btn primary" disabled={busy || !chosen.length}>{busy ? 'جارٍ التسجيل…' : 'تسجيل المرتجع'}</button>
      </form>
    </>}
  </section>;
}
