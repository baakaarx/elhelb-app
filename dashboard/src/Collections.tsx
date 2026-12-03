import { useCallback, useEffect, useRef, useState } from 'react';
import { api, patch } from './api';
import { dateTimeText } from './dates';
import { formatNumber } from './session';

/**
 * The office side of a field collection: the engineer files, this screen decides.
 *
 * Approving writes the money; rejecting writes a reason he can read. Nothing on the engineer's
 * side moves a balance, so the only thing that can is a click on this page — which is why the
 * amount and the photo of the paper sit next to the two buttons.
 */
type Collection = {
  id: string; customerId: string; customerName: string; amount: number; note: string;
  status: 'pending' | 'approved' | 'rejected'; repId?: string; repName?: string; reason?: string;
  decidedByName?: string; decidedAt?: number | null; receiptId?: string | null;
  createdAt: number; hasImage?: boolean;
};
const cash = (n: number) => `${n.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج.م`;
const statusText: Record<Collection['status'], string> = { pending: 'مستني المكتب', approved: 'اتأكد', rejected: 'مرفوض' };

export default function Collections({ timezone }: { timezone?: string }) {
  const [status, setStatus] = useState<Collection['status']>('pending');
  const [rows, setRows] = useState<Collection[] | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [image, setImage] = useState<{ id: string; data: string } | null>(null);
  const [reason, setReason] = useState<Record<string, string>>({});
  const [method, setMethod] = useState<Record<string, 'cash' | 'transfer' | 'cheque'>>({});
  const request = useRef(0);

  const load = useCallback(async () => {
    const ticket = ++request.current;
    setRows(null); setError(''); setImage(null);
    try {
      const result = await api<{ collections: Collection[] }>(`/api/field-collections?status=${status}`);
      if (ticket === request.current) setRows(result.collections);
    } catch (e) {
      if (ticket === request.current) { setRows([]); setError(e instanceof Error ? e.message : 'تعذر تحميل طلبات التحصيل.'); }
    }
  }, [status]);
  useEffect(() => { void load(); return () => { request.current++; }; }, [load]);

  async function openImage(row: Collection) {
    setError('');
    try { const result = await api<{ image: string }>(`/api/field-collections/${row.id}/image`); setImage({ id: row.id, data: result.image }); }
    catch (e) { setError(e instanceof Error ? e.message : 'تعذر فتح صورة الإيصال.'); }
  }
  /**
   * Over-ceiling approvals, waiting for the operator to look at the figures.
   *
   * The money is already in the engineer's hand, so refusing it outright would leave it unrecorded.
   * The server refuses once with the ceiling; this keeps the row and asks a second, deliberate
   * question. The confirmation is what makes the override attributable in the audit log.
   */
  const [overCeiling, setOverCeiling] = useState<Record<string, number>>({});
  async function decide(row: Collection, decision: 'approve' | 'reject', confirmExcess = false) {
    setBusy(true); setError(''); setMessage('');
    try {
      await patch(`/api/field-collections/${row.id}`, {
        decision,
        ...(decision === 'reject' ? { reason: reason[row.id] ?? '' } : { method: method[row.id] ?? 'cash' }),
        ...(confirmExcess ? { confirmExcess: true } : {}),
      });
      setOverCeiling(prev => { const next = { ...prev }; delete next[row.id]; return next; });
      setMessage(decision === 'approve' ? `اتأكد تحصيل ${cash(row.amount)} من ${row.customerName} واتسجل في حسابه.` : `اترفض طلب ${row.customerName}؛ الفلوس ما اتحسبتش.`);
      setReason(prev => { const next = { ...prev }; delete next[row.id]; return next; });
      await load();
    } catch (e) {
      // The ceiling is a threshold: hold the row and show what it was measured against.
      const ceiling = (e as { ceiling?: number }).ceiling;
      if ((e as { code?: string }).code === 'PAYMENT_OVER_CEILING' && typeof ceiling === 'number') {
        setOverCeiling(prev => ({ ...prev, [row.id]: ceiling }));
        setError('');
      } else setError(e instanceof Error ? e.message : 'تعذر تنفيذ القرار.');
    }
    finally { setBusy(false); }
  }

  return <section className="page">
    <header className="page-head"><div><h2>تحصيل الميدان</h2>
      <p className="muted">المهندس بيسجل اللي قبضه، والمكتب هو اللي بيأكده. الطلب المعلّق <strong>ما بيغيّرش حساب العميل</strong>؛ التأكيد بس هو اللي بيسجل الدفعة.</p></div></header>
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p className="ok-text" role="status">{message}</p>}
    <div className="filters" role="group" aria-label="حالة الطلبات">
      {(['pending', 'approved', 'rejected'] as const).map(value => <button key={value} className={status === value ? 'btn primary sm' : 'btn ghost sm'} aria-pressed={status === value} onClick={() => setStatus(value)}>{statusText[value]}</button>)}
      <button className="btn ghost sm" disabled={busy} onClick={() => void load()}>تحديث</button>
    </div>
    {rows === null ? <p>جارٍ تحميل طلبات التحصيل…</p> : rows.length === 0 ? <p className="muted">مفيش طلبات في الحالة دي.</p> :
      <ul className="stack-list">
        {rows.map(row => <li key={row.id} className="panel">
          <p><strong>{row.customerName}</strong> · {cash(row.amount)} · {statusText[row.status]} · {dateTimeText(row.createdAt, timezone)}</p>
          <p className="muted small">المهندس: {row.repName}{row.note ? ` · ملاحظة: ${row.note}` : ''}</p>
          {row.status !== 'pending' && <p className="muted small">القرار: {row.decidedByName}{row.decidedAt ? ` · ${dateTimeText(row.decidedAt, timezone)}` : ''}{row.receiptId ? ' · اتسجلت دفعة في حساب العميل' : ''}{row.reason ? ` · السبب: ${row.reason}` : ''}</p>}
          <div className="filters">
            {row.hasImage && <button className="btn ghost sm" disabled={busy} onClick={() => void openImage(row)}>{image?.id === row.id ? 'إخفاء الإيصال' : 'عرض الإيصال'}</button>}
            {row.status === 'pending' && <>
              <label className="field inline"><span>طريقة الدفع</span><select value={method[row.id] ?? 'cash'} onChange={e => setMethod(prev => ({ ...prev, [row.id]: e.target.value as 'cash' | 'transfer' | 'cheque' }))}><option value="cash">كاش</option><option value="transfer">تحويل بنكي</option><option value="cheque">شيك</option></select></label>
              <button className="btn primary sm" disabled={busy} onClick={() => void decide(row, 'approve')}>تأكيد واستلام</button>
              {overCeiling[row.id] !== undefined && (
                <div className="notice warn" role="alert">
                  <p><strong>المبلغ {cash(row.amount)} أكبر من المسموح ({cash(overCeiling[row.id])}).</strong></p>
                  <p className="muted small">
                    الفلوس اتقبضت فعلًا من العميل. لو متأكد إن المبلغ صح، التأكيد هيسجل الإيصال باسمك في سجل التدقيق مع السقف.
                    لو فيه غلط، ارفض الطلب واطلب من المهندس يعدله.
                  </p>
                  <button className="btn danger sm" disabled={busy} onClick={() => void decide(row, 'approve', true)}>أنا متأكد — سجّل الإيصال</button>
                </div>
              )}
              <label className="field inline"><span>سبب الرفض</span><input value={reason[row.id] ?? ''} onChange={e => setReason(prev => ({ ...prev, [row.id]: e.target.value }))} /></label>
              <button className="btn ghost sm" disabled={busy || (reason[row.id] ?? '').trim().length < 3} onClick={() => void decide(row, 'reject')}>رفض</button>
            </>}
          </div>
          {image?.id === row.id && <img src={image.data} alt={`إيصال تحصيل ${row.customerName}`} style={{ maxWidth: '100%', marginTop: 8 }} />}
        </li>)}
      </ul>}
    <p className="muted small">عدد الطلبات في الحالة دي: {formatNumber(rows?.length ?? 0)}. آخر ٢٠٠ طلب.</p>
  </section>;
}
