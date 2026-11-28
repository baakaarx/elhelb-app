import FoldList from './FoldList';
import { useReveal } from './useReveal';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { ApiError, api, del, patch, post } from './api';
import { ago, formatNumber } from './session';
import ConfirmAction from './ConfirmAction';
import { customerStageLabels } from './types';
import CustomerAnalytics from './CustomerAnalytics';
import type { AreaBook, Customer, CustomerStage, PriceTier } from './types';

const POOL = '';
const EMPTY_FORM = {
  name: '', phone: '', governorate: '', district: '', village: '', notes: '',
  stage: 'new' as CustomerStage, lostReason: '', repId: POOL, priceTierId: POOL,
};
const STAGES = Object.keys(customerStageLabels) as CustomerStage[];
const messageOf = (error: unknown, fallback: string) => (error instanceof ApiError && error.message ? error.message : fallback);

export default function Customers({ timezone }: { timezone?: string }) {
  const analysisPanel = useReveal<HTMLDivElement>();
  const [requestedCustomer, setRequestedCustomer] = useState<{ id: string; nonce: number } | null>(null);
  const [book, setBook] = useState<AreaBook | null>(null);
  const [result, setResult] = useState<{query:string; customers:Customer[]; hasMore:boolean} | null>(null);
  // The price list's headings: which column of it each customer buys at. Read here, edited in the
  // الأصناف screen — the book only records the choice.
  const [tiers, setTiers] = useState<PriceTier[]>([]);
  const [filters, setFilters] = useState({ q: '', includeInactive: false });
  const [page, setPage] = useState(0);
  const requestNumber = useRef(0);
  const revision = useRef<string | undefined>(undefined);
  const [changedNotice, setChangedNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [listInvalid, setListInvalid] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [editing, setEditing] = useState<Customer | 'new' | null>(null);
  const customerForm = useReveal<HTMLFormElement>();
  const [form, setForm] = useState(EMPTY_FORM);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  // The row whose engineer picker is open, and the id being written to (so one spinner per action).
  const [busyRow, setBusyRow] = useState('');
  const [assigning, setAssigning] = useState<string | null>(null);

  const query = useMemo(() => {
    const params = new URLSearchParams();
    if (filters.q.trim()) params.set('q', filters.q.trim());
    if (filters.includeInactive) params.set('includeInactive', '1');
    params.set('limit', '100');
    params.set('offset', String(page * 100));
    return params.toString();
  }, [filters, page]);

  const currentQuery = useRef(query); currentQuery.current = query;
  const ready = result?.query === query;
  const customers = ready ? result.customers : [];
  const hasMore = ready ? result.hasMore : false;

  const load = useCallback(async () => {
    if (currentQuery.current !== query) return;
    const request = ++requestNumber.current;
    setLoading(true); setError('');
    try {
      const [list, areas, kinds] = await Promise.all([
        api<{ customers: Customer[]; hasMore: boolean; revision?: string }>(`/api/customers?${query}${page > 0 && revision.current !== undefined ? `&revision=${encodeURIComponent(revision.current)}` : ''}`),
        api<AreaBook>('/api/customers/areas'),
        api<{ tiers: PriceTier[] }>('/api/price-tiers'),
      ]);
      if (request !== requestNumber.current || currentQuery.current !== query) return;
      revision.current = list.revision;
      setResult({query, customers:list.customers, hasMore:list.hasMore});
      setBook(areas);
      setTiers(kinds.tiers);
      setListInvalid(false);setError('');
    } catch (e) {
      if (request === requestNumber.current && currentQuery.current === query) {
        if (e instanceof ApiError && e.code === 'CUSTOMERS_CHANGED' && page > 0) { revision.current = undefined; setChangedNotice('تغيرت قائمة العملاء؛ رجعنا للصفحة الأولى لتجنب فقد أو تكرار سجلات.'); setPage(0); }
        else {setListInvalid(true);setError(`تعذر تحميل قائمة العملاء. أعد التحميل قبل المحاولة مرة أخرى. ${messageOf(e, '')}`);}
      }
    } finally {
      if (request === requestNumber.current && currentQuery.current === query) setLoading(false);
    }
  }, [query, page]);

  useEffect(() => { const timer = setTimeout(() => void load(), 200); return () => { clearTimeout(timer); requestNumber.current++; }; }, [load]);

  const engineers = book?.engineers ?? [];
  const nameOf = (id: string | null) => (id ? engineers.find(rep => rep.id === id)?.name ?? 'مهندس محذوف' : 'من غير مهندس');
  function openCreate() {
    setForm({ ...EMPTY_FORM });
    setFormError(''); setMessage('');
    setEditing('new');
    customerForm.reveal();
  }
  function openEdit(customer: Customer) {
    setForm({
      name: customer.name, phone: customer.phone, governorate: customer.governorate, district: customer.district,
      village: customer.village, notes: customer.notes, stage: customer.stage, lostReason: customer.lostReason,
      repId: customer.repId ?? POOL, priceTierId: customer.priceTierId ?? POOL,
    });
    setFormError(''); setMessage('');
    setEditing(customer);
    customerForm.reveal();
  }
  const closeForm = () => { setEditing(null); setFormError(''); };

  async function save(event: FormEvent) {
    event.preventDefault();
    // Narrowed once, here: `editing` is state, so nothing inside this function can prove to the
    // compiler that the form is open on an existing row rather than on `null`.
    const current = editing;
    const name = form.name.trim();
    if (name.length < 2) { setFormError('اكتب اسم العميل أو المزرعة — حرفين على الأقل.'); return; }
    if (form.stage === 'lost' && !form.lostReason.trim()) { setFormError('اكتب سبب رفض العميل قبل ما تقفله.'); return; }
    setSaving(true);
    setFormError('');
    const fields = {
      name, phone: form.phone.trim(), governorate: form.governorate.trim(), district: form.district.trim(),
      village: form.village.trim(), notes: form.notes.trim(), stage: form.stage, lostReason: form.lostReason.trim(),
    };
    // Which column of the price list he buys at. Sent only when it moved: a customer already quoted at a
    // type the office has since stopped must survive an edit of his phone number, and the server refuses a
    // stopped type as a new choice.
    const priceTier = { priceTierId: form.priceTierId || null };
    const tierChanged = form.priceTierId !== (current && current !== 'new' ? current.priceTierId ?? POOL : POOL);
    let fieldsSaved = false;
    try {
      if (current === 'new') {
        await post('/api/customers', { ...fields, repId: form.repId || null, ...priceTier });
      } else if (current) {
        // One PATCH for the row, and the type is only in it when it actually moved.
        await patch(`/api/customers/${current.id}`, tierChanged ? { ...fields, ...priceTier } : fields);
        fieldsSaved = true;
        // The link is its own call, with its own refusal («ادمج العميلين الأول») — so it is asked after
        // the fields are saved, and the message below says which half happened.
        const target = form.repId || null;
        if (target !== (current.repId ?? null)) await post(`/api/customers/${current.id}/assign`, { repId: target });
      }
      closeForm();
      setMessage(current === 'new' ? 'العميل اتضاف.' : 'بيانات العميل اتحفظت.');
      await load();
    } catch (e) {
      // «اتحفظت لكن النقل اترفض» is only true once the row itself went in; saying it after a refused
      // first call would send the office to look for a half-saved record that was never written.
      const rejected = e instanceof ApiError && e.status >= 400 && e.status < 500 && ![401,403,408,429].includes(e.status);
      setFormError(fieldsSaved
        ? rejected
          ? `البيانات اتحفظت، لكن النقل اترفض: ${messageOf(e, 'تعذر ربط العميل.')}`
          : `البيانات اتحفظت، لكن تعذر التأكد من نقل العميل. راجع ربطه في القائمة قبل المحاولة مرة أخرى. ${messageOf(e, '')}`
        : messageOf(e, 'تعذر حفظ العميل.'));
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function assign(customer: Customer, repId: string | null) {
    setBusyRow(customer.id); setMessage('');
    try {
      await post(`/api/customers/${customer.id}/assign`, { repId });
      setAssigning(null);
      setMessage('تم تحديث مهندس العميل.');
      await load();
    } catch (e) {
      await load();
      setError(messageOf(e, 'تعذر ربط العميل بالمهندس.'));
    } finally {
      setBusyRow('');
    }
  }

  async function setActive(customer: Customer, active: boolean) {
    setBusyRow(customer.id); setMessage('');
    try {
      await patch(`/api/customers/${customer.id}`, { active });
      setMessage(active ? 'العميل اتفعّل.' : 'العميل اتوقف.');
      await load();
    } catch (e) {
      setError(messageOf(e, 'تعذر تغيير حالة العميل.'));
    } finally {
      setBusyRow('');
    }
  }

  /**
   * Deleting is the one action here that cannot be undone, so the button asks twice and the failure is
   * reported instead of thrown: a server that refuses («عليه زيارات») is a normal answer, and
   * ConfirmAction has no catch of its own — an escaping rejection would sit in the console.
   */
  async function remove(customer: Customer) {
    setBusyRow(customer.id); setMessage('');
    try {
      await del(`/api/customers/${customer.id}`);
      setMessage('العميل اتحذف.');
      await load();
    } catch (e) {
      await load();
      setError(messageOf(e, 'تعذر حذف العميل.'));
    } finally {
      setBusyRow('');
    }
  }

  const totals = book?.totals ?? { customers: 0, unassigned: 0, areas: 0 };
  const set = (patch_: Partial<typeof filters>) => { setPage(0); setFilters(value => ({ ...value, ...patch_ })); };

  return (
    <section className="page">
      {changedNotice && <p className="muted" role="status">{changedNotice}</p>}
      <header className="page-head">
        <h2>قائمة العملاء</h2>
        <button className="btn primary" disabled={loading || listInvalid || !ready} onClick={openCreate}>عميل جديد</button>
      </header>
      <div className="panel filters">
        <label className="field inline"><span>بحث</span>
          <input value={filters.q} onChange={event => set({ q: event.target.value })} placeholder="اسم أو تليفون أو قرية" />
        </label>
        <label className="field inline"><span>إظهار الموقوفين</span>
          <input type="checkbox" checked={filters.includeInactive} onChange={event => set({ includeInactive: event.target.checked })} />
        </label>
      </div>

      {error && <p className="error banner" role="alert">{error}</p>}
      {message && <p className="ok-text" role="status">{message}</p>}
      {listInvalid && <button type="button" className="btn ghost sm" disabled={loading} onClick={()=>void load()}>إعادة تحميل العملاء</button>}

      {editing && (
        <CustomerForm
          formRef={customerForm.ref}
          editing={editing}
          form={form}
          setForm={setForm}
          error={formError}
          saving={saving || loading || listInvalid || !ready}
          tiers={tiers}
          engineers={engineers}
          onCancel={closeForm}
          onSave={save}
        />
      )}

      {!ready && !error && <p role="status">جارٍ تحميل العملاء للبحث المختار…</p>}
      {ready && <div className="panel">
        {loading && <p role="status">جارٍ تحديث العملاء؛ التعديل متوقف حتى اكتمال التحديث.</p>}
        {listInvalid && !loading && <p className="notice">العملاء المعروضون قدام ولا يمكن تعديلهم؛ أعد التحميل قبل المتابعة.</p>}
        <fieldset disabled={loading || listInvalid} style={{border:0,padding:0,margin:0,minWidth:0}}>
        <h3 className="panel-title">
          العملاء في الصفحة · {formatNumber(customers.length)}
        </h3>
        {customers.length === 0 && !loading ? (
          <p className="empty">
            {totals.customers
              ? 'مفيش عملاء مطابقين للبحث.'
              : 'مفيش عملاء لسه. اضغط «عميل جديد» عشان تضيف أول عميل.'}
          </p>
        ) : (
          <FoldList label="قائمة العملاء"><div className="kpi-table-wrap customers-table">
            <table className="kpi-table">
              <thead>
                <tr>
                  <th>العميل</th><th>المهندس</th><th>المرحلة</th><th>نوع السعر</th><th>الزيارات</th><th></th>
                </tr>
              </thead>
              <tbody>
                {customers.map(customer => (
                  <tr key={customer.id} style={customer.active ? undefined : { opacity: 0.6 }}>
                    <td>
                      <strong>{customer.name}</strong>
                      {customer.active ? null : <em className="muted small"> · موقوف</em>}
                      {/* Everything that only explains the name lives under it now. Nine columns of
                          read-only text plus four buttons was a table that scrolled sideways and wrapped. */}
                      {customer.phone ? <small className="mono">{customer.phone}</small> : null}
                      <small>{[customer.governorate, customer.district, customer.village].filter(Boolean).join(' / ') || 'من غير منطقة'}</small>
                      {customer.notes ? <small>{customer.notes}</small> : null}
                      {customer.stage === 'lost' && customer.lostReason ? <small>سبب الرفض: {customer.lostReason}</small> : null}
                    </td>
                    <td>
                      <span>{customer.repId ? customer.repName || nameOf(customer.repId) : 'من غير مهندس'}</span>
                      <div className="assignment-actions">
                        {assigning === customer.id ? <>
                          <select className="rowpick" value={customer.repId ?? POOL} disabled={busyRow === customer.id}
                            onChange={event => void assign(customer, event.target.value || null)} aria-label={`اختار مهندس ${customer.name}`}>
                            <option value={POOL}>من غير مهندس</option>
                            {engineers.map(rep => <option key={rep.id} value={rep.id} disabled={!rep.active}>{rep.name}{rep.region ? ` — ${rep.region}` : ''}{rep.active ? '' : ' (موقوف)'}</option>)}
                          </select>
                          <button className="btn ghost sm" onClick={() => setAssigning(null)}>إلغاء</button>
                        </> : <button className="btn ghost sm" disabled={busyRow === customer.id} onClick={() => setAssigning(customer.id)}>{customer.repId ? 'تغيير المهندس' : 'إضافة مهندس'}</button>}
                      </div>
                      {busyRow === customer.id ? <small>جارٍ الحفظ…</small> : null}
                    </td>
                    <td><span className={customer.stage === 'lost' ? 'pill warn' : 'pill'}>{customerStageLabels[customer.stage]}</span></td>
                    <td>
                      {customer.priceTierName || <span className="pill warn" title="نوع السعر مش محدد له — أي طلبية عليه تتسعّر باليد">باليد</span>}
                    </td>
                    <td>
                      <span className="mono">{formatNumber(customer.visitCount)}</span>
                      {customer.openVisits ? <em className="pill ok"> جارية</em> : null}
                      <small>{customer.lastVisitAt ? ago(customer.lastVisitAt) : 'ما اتزارش'}</small>
                    </td>
                    <td>
                      <span className="row-actions">
                        <button className="btn ghost sm" onClick={() => { setRequestedCustomer(prev => ({ id: customer.id, nonce: (prev?.nonce ?? 0) + 1 })); analysisPanel.reveal(); }}>المشتريات والفواتير</button>
                        <button className="btn ghost sm" onClick={() => openEdit(customer)}>تعديل</button>
                        <button className="btn ghost sm" disabled={busyRow === customer.id} onClick={() => void setActive(customer, !customer.active)}>{customer.active ? 'وقف' : 'رجّع للشغل'}</button>
                        <ConfirmAction
                          label="حذف"
                          confirmLabel="امسحه نهائيًا"
                          detail={customer.visitCount
                            ? `عليه ${formatNumber(customer.visitCount)} زيارة — الحذف مش مسموح للحفاظ على تاريخه. الأحسن توقّفه.`
                            : 'مفيش عليه زيارات. لو عليه طلبيات، الحذف هيترفض للحفاظ على تاريخه.'}
                          onConfirm={() => remove(customer)}
                        />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div></FoldList>
        )}
        {(page > 0 || hasMore) && <div className="filters">
          <button className="btn ghost sm" disabled={loading || page === 0} onClick={() => setPage(p => p - 1)}>السابق</button>
          <span>صفحة {formatNumber(page + 1)}</span>
          <button className="btn ghost sm" disabled={loading || !hasMore} onClick={() => setPage(p => p + 1)}>التالي</button>
        </div>}
        </fieldset>
      </div>}
      <div ref={analysisPanel.ref} className="reveal-target" tabIndex={-1}>
        <CustomerAnalytics requestedCustomer={requestedCustomer} timezone={timezone} />
      </div>
    </section>
  );
}

/** One form for adding and editing. The engineer select is the assignment, and it travels alone. */
function CustomerForm({ formRef, editing, form, setForm, error, saving, tiers, engineers, onCancel, onSave }: {
  formRef: RefObject<HTMLFormElement | null>;
  editing: Customer | 'new';
  form: typeof EMPTY_FORM;
  setForm: (value: typeof EMPTY_FORM) => void;
  error: string;
  saving: boolean;
  tiers: PriceTier[];
  engineers: AreaBook['engineers'];
  onCancel: () => void;
  onSave: (event: FormEvent) => void;
}) {
  const field = (key: keyof typeof EMPTY_FORM) => ({
    value: String(form[key] ?? ''),
    onChange: (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value }),
  });
  const isNew = editing === 'new';
  return (
    <form className="panel reveal-target" ref={formRef} tabIndex={-1} onSubmit={onSave}>
      <h3 className="panel-title">{isNew ? 'عميل جديد في قائمة الشركة' : `تعديل: ${editing.name}`}</h3>
      <div className="work-form">
        <label className="field inline">
          <span>اسم العميل / المزرعة</span>
          <input required minLength={2} maxLength={120} autoFocus {...field('name')} placeholder="زي ما العميل بيقول على نفسه" />
        </label>
        <label className="field inline">
          <span>التليفون</span>
          <input dir="ltr" maxLength={30} {...field('phone')} placeholder="01xxxxxxxxx" />
        </label>
        <label className="field inline">
          <span>المحافظة</span>
          <input maxLength={80} {...field('governorate')} placeholder="الغربية" />
        </label>
        <label className="field inline">
          <span>المركز</span>
          <input maxLength={80} {...field('district')} placeholder="طنطا" />
        </label>
        <label className="field inline">
          <span>القرية</span>
          <input maxLength={120} {...field('village')} />
        </label>
        <label className="field inline">
          <span>المرحلة</span>
          <select {...field('stage')} onChange={event => setForm({ ...form, stage: event.target.value as CustomerStage })}>
            {STAGES.map(stage => <option key={stage} value={stage}>{customerStageLabels[stage]}</option>)}
          </select>
        </label>
        <label className="field inline">
          <span>نوع السعر</span>
          <select value={form.priceTierId} onChange={event => setForm({ ...form, priceTierId: event.target.value })}>
            <option value={POOL}>من غير تحديد — يتسعّر باليد</option>
            {tiers.map(tier => <option key={tier.id} value={tier.id}>{tier.name}{tier.active ? '' : ' (موقوف)'}</option>)}
          </select>
        </label>
        <label className="field inline">
          <span>{isNew ? 'المهندس' : 'نقل إلى مهندس'}</span>
          <select value={form.repId} onChange={event => setForm({ ...form, repId: event.target.value })}>
            <option value={POOL}>من غير مهندس — يفضل في قائمة الشركة</option>
            {engineers.map(rep => <option key={rep.id} value={rep.id} disabled={!rep.active && rep.id !== form.repId}>{rep.name}{rep.active ? '' : ' (موقوف)'}</option>)}
          </select>
        </label>
      </div>
      {form.stage === 'lost' && (
        <div className="filters">
          <label className="field inline">
            <span>سبب الرفض</span>
            <input required maxLength={300} {...field('lostReason')} placeholder="السعر أعلى من السوق / بيشتري من تاني" />
          </label>
        </div>
      )}
      <div className="filters">
        <label className="field inline" style={{ flex: '1 1 320px' }}>
          <span>ملاحظات</span>
          <input maxLength={1000} {...field('notes')} placeholder="محصوله، مساحته، أي حاجة لازم المهندس يعرفها" />
        </label>
        <button className="btn primary sm" type="submit" disabled={saving}>{saving ? 'جارٍ الحفظ…' : 'حفظ'}</button>
        <button className="btn ghost sm" type="button" onClick={onCancel}>إلغاء</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
